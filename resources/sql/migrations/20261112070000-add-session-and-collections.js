'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('devices', 'active_reading_history_id', {
      type: Sequelize.UUID,
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('devices', 'active_session_user_id', {
      type: Sequelize.UUID,
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('devices', 'session_expires_at', {
      type: Sequelize.DATE,
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('reading_histories', 'collection_name', {
      type: Sequelize.STRING(255),
      allowNull: true,
      defaultValue: null,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('reading_histories', 'collection_name');
    await queryInterface.removeColumn('devices', 'session_expires_at');
    await queryInterface.removeColumn('devices', 'active_session_user_id');
    await queryInterface.removeColumn('devices', 'active_reading_history_id');
  },
};
