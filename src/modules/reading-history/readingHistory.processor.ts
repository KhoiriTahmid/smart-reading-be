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
  READING_APPEND_JOB_NAME,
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
    job: Job<{
      historyId: string;
      lang?: ReadingLang;
      scanKey?: string;
      startPageNumber?: number;
    }>,
  ): Promise<void> {
    if (job.name === READING_APPEND_JOB_NAME) {
      await this.processAppendJob(job);
      return;
    }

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
        throw new UnrecoverableError('No text found in the document');
      }

      const totalPages =
        ocrResult.total_pages ?? (ocrResult.pages?.length || 1);
      const pagesData: ReadingHistoryPage[] = ocrResult.pages?.length
        ? ocrResult.pages.map((p, idx) => ({
            pageNumber: p.page_number,
            text: p.text,
            lines: p.lines,
            avgConfidence: p.avg_confidence,
            sourceFileKey: row.sourceFileKey,
            sourcePageNumber: p.page_number ?? idx + 1,
          }))
        : [
            {
              pageNumber: 1,
              text: clean,
              lines: ocrResult.lines,
              avgConfidence: ocrResult.avg_confidence,
              sourceFileKey: row.sourceFileKey,
              sourcePageNumber: 1,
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

    const TTS_CONCURRENCY = 3;
    const ttsTasks = currentPages.map((page) => async () => {
      const pageText = page.text?.trim();
      if (!pageText) {
        page.audioKey = null;
        return;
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
    });

    for (let i = 0; i < ttsTasks.length; i += TTS_CONCURRENCY) {
      const batch = ttsTasks.slice(i, i + TTS_CONCURRENCY);
      await Promise.all(batch.map((task) => task()));
    }

    const firstPageWithAudio = currentPages.find((p) => p.audioKey);
    primaryAudioKey = firstPageWithAudio?.audioKey ?? null;

    await row.update({
      pages: currentPages,
      audioUrl: primaryAudioKey,
      status: ReadingStatus.COMPLETED,
      errorMessage: null,
      ...(anyTruncated
        ? {
            remark: `Audio generated from the first ${TTS_MAX_CHARS} characters of oversized pages`,
          }
        : {}),
    });
  }

  private async processAppendJob(
    job: Job<{
      historyId: string;
      lang?: ReadingLang;
      scanKey?: string;
      startPageNumber?: number;
    }>,
  ): Promise<void> {
    const {
      historyId,
      scanKey,
      startPageNumber = 1,
      lang: jobLang,
    } = job.data;

    const row = await this.readingHistoryModel.findByPk(historyId);
    if (!row) {
      throw new UnrecoverableError('Reading history not found (deleted?)');
    }
    if (!scanKey) {
      throw new UnrecoverableError('Append job is missing scanKey');
    }

    const storedLang = (row.metaDevice as { lang?: string } | null)?.lang;
    const rawLang = jobLang ?? storedLang;
    const lang: ReadingLang = READING_LANGS.includes(rawLang as ReadingLang)
      ? (rawLang as ReadingLang)
      : DEFAULT_READING_LANG;

    await row.update({ status: ReadingStatus.OCR_PROCESSING });

    const ocrResult = await this.ocrClient.ocr(scanKey, lang);
    const clean = ocrResult.text.trim();
    if (!clean) {
      if (Array.isArray(row.pages) && row.pages.length > 0) {
        await row.update({
          status: ReadingStatus.COMPLETED,
          errorMessage: null,
          remark: 'Last scanned spread had no readable text',
        });
        return;
      }
      throw new UnrecoverableError('No text found in the scanned pages');
    }

    const newPages: ReadingHistoryPage[] = ocrResult.pages?.length
      ? ocrResult.pages.map((p, idx) => ({
          pageNumber: startPageNumber + idx,
          text: p.text,
          lines: p.lines,
          avgConfidence: p.avg_confidence,
          sourceFileKey: scanKey,
          sourcePageNumber: p.page_number ?? idx + 1,
        }))
      : [
          {
            pageNumber: startPageNumber,
            text: clean,
            lines: ocrResult.lines,
            avgConfidence: ocrResult.avg_confidence,
            sourceFileKey: scanKey,
            sourcePageNumber: 1,
          },
        ];

    await row.update({ status: ReadingStatus.TTS_PROCESSING });

    const voice: ReadingVoice = READING_VOICES.includes(
      row.voice as ReadingVoice,
    )
      ? (row.voice as ReadingVoice)
      : DEFAULT_READING_VOICE;

    const TTS_CONCURRENCY = 3;
    const ttsTasks = newPages.map((page) => async () => {
      const pageText = page.text?.trim();
      if (!pageText) {
        page.audioKey = null;
        return;
      }

      const ttsText =
        pageText.length > TTS_MAX_CHARS
          ? pageText.slice(0, TTS_MAX_CHARS)
          : pageText;

      const { audio_key } = await this.ocrClient.tts({
        historyId,
        text: ttsText,
        voice,
        lang,
        pageNumber: page.pageNumber,
      });

      page.audioKey = audio_key;
    });

    for (let i = 0; i < ttsTasks.length; i += TTS_CONCURRENCY) {
      const batch = ttsTasks.slice(i, i + TTS_CONCURRENCY);
      await Promise.all(batch.map((task) => task()));
    }

    const existingPages = Array.isArray(row.pages) ? [...row.pages] : [];
    const pageMap = new Map<number, ReadingHistoryPage>();
    for (const p of existingPages) {
      pageMap.set(p.pageNumber, p);
    }
    for (const p of newPages) {
      pageMap.set(p.pageNumber, p);
    }

    const mergedPages = Array.from(pageMap.values()).sort(
      (a, b) => a.pageNumber - b.pageNumber,
    );
    const fullText = mergedPages
      .map((p) => p.text?.trim())
      .filter(Boolean)
      .join('\n\n');
    const primaryAudioKey =
      row.audioUrl ?? mergedPages.find((p) => p.audioKey)?.audioKey ?? null;

    await row.update({
      pages: mergedPages,
      pageCount: mergedPages.length,
      extractedText: fullText || null,
      audioUrl: primaryAudioKey,
      status: ReadingStatus.COMPLETED,
      errorMessage: null,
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

    if (!permanent) return;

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
