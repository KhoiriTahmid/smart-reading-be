'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('reading_histories', 'visibility', {
      type: Sequelize.STRING(20),
      allowNull: false,
      defaultValue: 'PUBLIC',
    });

    await queryInterface.addColumn('devices', 'active_session_visibility', {
      type: Sequelize.STRING(20),
      allowNull: true,
      defaultValue: 'PRIVATE',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('devices', 'active_session_visibility');
    await queryInterface.removeColumn('reading_histories', 'visibility');
  },
};
