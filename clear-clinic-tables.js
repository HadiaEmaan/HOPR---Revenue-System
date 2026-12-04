'use strict';

const protectedTables = new Set(['users', 'pms_schema_version']);

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

async function clearClinicTables(database) {
  await database.exec('BEGIN IMMEDIATE');
  try {
    const tables = (await database.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()).map(row => row.name);
    if (!tables.includes('users')) throw new Error('The accounts table is missing. No data was cleared.');

    const admins = await database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get();
    if (Number(admins.count) < 1) throw new Error('No admin account exists. No data was cleared.');

    const dataTables = tables.filter(table => !protectedTables.has(table));
    const dataTableSet = new Set(dataTables);
    const childrenByParent = new Map(dataTables.map(table => [table, []]));
    for (const table of dataTables) {
      const foreignKeys = await database.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all();
      for (const foreignKey of foreignKeys) {
        if (dataTableSet.has(foreignKey.table)) childrenByParent.get(foreignKey.table).push(table);
      }
    }

    const deleting = new Set();
    const deleted = new Set();
    const deletionOrder = [];
    function addTableAndChildren(table) {
      if (deleted.has(table)) return;
      if (deleting.has(table)) throw new Error('Clinic data tables contain a foreign-key cycle. No data was cleared.');
      deleting.add(table);
      for (const child of childrenByParent.get(table)) addTableAndChildren(child);
      deleting.delete(table);
      deleted.add(table);
      deletionOrder.push(table);
    }
    for (const table of dataTables) addTableAndChildren(table);

    const counts = {};
    for (const table of deletionOrder) {
      const count = await database.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)}`).get();
      counts[table] = Number(count.count);
      await database.exec(`DELETE FROM ${quoteIdentifier(table)}`);
    }

    const sequenceTable = await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
    if (sequenceTable) await database.exec('DELETE FROM sqlite_sequence');
    const accountsPreserved = Number((await database.prepare('SELECT COUNT(*) AS count FROM users').get()).count);
    await database.exec('COMMIT');
    return {
      accountsPreserved,
      counts
    };
  } catch (error) {
    if (database.isTransaction) await database.exec('ROLLBACK');
    throw error;
  }
}

module.exports = { clearClinicTables };
