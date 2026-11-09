import { Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import { ReadingHistoryModel } from './readingHistory.entity';
import { ReadingStatus } from './readingHistory.constants';
import { ReadingHistoryPage } from './readingHistory.contract';
import {
  DEFAULT_READING_LANG,
  DEFAULT_READING_VOICE,
  READINGS_QUEUE,
  READING_LANGS,
  READING_VOICES,
  ReadingLang,
  ReadingVoice,
  TTS_MAX_CHARS,
} from './readingHistory.pipeline';
import { OcrTtsService } from '../ocr-tts/ocr-tts.service';

/**
 * concurrency 1 on purpose: the OCR/TTS service runs on 2 CPU / 4 GB
 * and handles one heavy job at a time.
 */
@Processor(READINGS_QUEUE, { concurrency: 1 })
export class ReadingHistoriesProcessor extends WorkerHost {
  private readonly logger = new Logger(ReadingHistoriesProcessor.name);

  constructor(
    @InjectModel(ReadingHistoryModel)
    private readonly readingHistoryModel: typeof ReadingHistoryModel,
    private readonly ocrClient: OcrTtsService,
  ) {
    super();
  }

  async process(
    job: Job<{ historyId: string; lang?: ReadingLang }>,
  ): Promise<void> {
    const { historyId, lang: jobLang } = job.data;

    const row = await this.readingHistoryModel.findByPk(historyId);
    if (!row) {
      throw new UnrecoverableError('Reading history not found (deleted?)');
    }
    if (row.status === ReadingStatus.COMPLETED && row.audioUrl) return;
    if (!row.sourceFileKey) {
      throw new UnrecoverableError('Reading history has no source file');
    }

    const storedLang = (row.metaDevice as { lang?: string } | null)?.lang;
    const rawLang = jobLang ?? storedLang;
    const lang: ReadingLang = READING_LANGS.includes(rawLang as ReadingLang)
      ? (rawLang as ReadingLang)
      : DEFAULT_READING_LANG;

    // ---- Stage 1: OCR (skipped on retry when text is already saved) ----
    let ocrPages = row.pages;
    if (!row.extractedText) {
      await row.update({ status: ReadingStatus.OCR_PROCESSING });

      const ocrResult = await this.ocrClient.ocr(row.sourceFileKey, lang);
      const clean = ocrResult.text.trim();
      if (!clean) {
        // Retrying the same blank file will not change anything
        throw new UnrecoverableError('No text found in the document');
      }

      const totalPages =
        ocrResult.total_pages ?? (ocrResult.pages?.length || 1);
      const pagesData: ReadingHistoryPage[] = ocrResult.pages?.length
        ? ocrResult.pages.map((p) => ({
            pageNumber: p.page_number,
            text: p.text,
            lines: p.lines,
            avgConfidence: p.avg_confidence,
          }))
        : [
            {
              pageNumber: 1,
              text: clean,
              lines: ocrResult.lines,
              avgConfidence: ocrResult.avg_confidence,
            },
          ];

      await row.update({
        extractedText: clean,
        pageCount: totalPages,
        pages: pagesData,
        status: ReadingStatus.OCR_DONE,
      });
      ocrPages = pagesData;
    }

    // ---- Stage 2: TTS ----
    await row.update({ status: ReadingStatus.TTS_PROCESSING });

    const voice: ReadingVoice = READING_VOICES.includes(
      row.voice as ReadingVoice,
    )
      ? (row.voice as ReadingVoice)
      : DEFAULT_READING_VOICE;

    const currentPages: ReadingHistoryPage[] = (
      ocrPages ?? [{ pageNumber: 1, text: row.extractedText! }]
    ).map((p) => ({ ...p }));

    let primaryAudioKey: string | null = null;
    let anyTruncated = false;

    for (const page of currentPages) {
      const pageText = page.text?.trim();
      if (!pageText) {
        page.audioKey = null;
        continue;
      }

      let ttsText = pageText;
      if (ttsText.length > TTS_MAX_CHARS) {
        ttsText = ttsText.slice(0, TTS_MAX_CHARS);
        anyTruncated = true;
      }

      const { audio_key } = await this.ocrClient.tts({
        historyId,
        text: ttsText,
        voice,
        lang,
        pageNumber: currentPages.length > 1 ? page.pageNumber : undefined,
      });

      page.audioKey = audio_key;
      if (!primaryAudioKey) {
        primaryAudioKey = audio_key;
      }
    }

    await row.update({
      pages: currentPages,
      audioUrl: primaryAudioKey, // stores the primary bucket KEY, presigned on read
      status: ReadingStatus.COMPLETED,
      errorMessage: null,
      ...(anyTruncated
        ? {
            remark: `Audio generated from the first ${TTS_MAX_CHARS} characters of oversized pages`,
          }
        : {}),
    });
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<{ historyId: string }> | undefined, err: Error) {
    if (!job) return;

    const maxAttempts = job.opts.attempts ?? 1;
    const permanent =
      err instanceof UnrecoverableError ||
      err.name === 'UnrecoverableError' ||
      job.attemptsMade >= maxAttempts;

    this.logger.warn(
      `Job ${job.id} failed (attempt ${job.attemptsMade}/${maxAttempts}` +
        `${permanent ? ', final' : ''}): ${err.message}`,
    );

    if (!permanent) return; // BullMQ will retry, keep the current status

    await this.readingHistoryModel.update(
      {
        status: ReadingStatus.FAILED,
        errorMessage: err.message.slice(0, 1000),
      },
      { where: { historyId: job.data.historyId } },
    );
  }

  @OnWorkerEvent('error')
  onError(err: Error) {
    this.logger.error(`Worker error: ${err.message}`);
  }
}
