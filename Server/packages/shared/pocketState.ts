import type { Database } from 'bun:sqlite';

// Transfer only data rows. The destination always creates its own schema.
const tables = {
  properties: 'entity,script,name,value',
  world_player_data: 'actor_key,actor_id,section,value,updated_at',
  game_keys: 'name,id,state,value,description',
  npc_state: 'entity,state,updated_at',
  deployables: 'id,prefab,owner,x,y,z,yaw,ttl,expires_at',
} as const;
export type PocketRows = Record<string, (string | number | null)[][]>;
export type PocketCheckpoint = { previous: string; epoch: string; rows: PocketRows };

export function pocketRows(db: Database, id: string): PocketRows {
  const rows: PocketRows = {};
  for (const [table, columns] of Object.entries(tables)) {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    rows[table] = db
      .query(`SELECT ${columns} FROM ${table} WHERE zone=?`)
      .values(id) as PocketRows[string];
  }
  return rows;
}

export function validateRows(rows: PocketRows) {
  if (!rows || typeof rows !== 'object' || Array.isArray(rows))
    throw Error('Invalid pocket state');
  for (const [name, items] of Object.entries(rows)) {
    if (!Object.hasOwn(tables, name) || !Array.isArray(items)) throw Error('Invalid pocket state');
    const width = tables[name as keyof typeof tables].split(',').length;
    for (const row of items) {
      if (
        !Array.isArray(row) ||
        row.length !== width ||
        row.some((value) => value !== null && typeof value !== 'string' && !Number.isFinite(value))
      )
        throw Error('Invalid pocket state row');
    }
  }
}

export function restorePocket(db: Database, id: string, snapshot: PocketCheckpoint) {
  validateRows(snapshot.rows);
  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS pocket_checkpoint(zone TEXT PRIMARY KEY, epoch TEXT NOT NULL)');
    const local = db
      .query<{ epoch: string }, [string]>('SELECT epoch FROM pocket_checkpoint WHERE zone=?')
      .get(id);
    // A returning host can recover writes newer than the last periodic checkpoint.
    if (local?.epoch !== snapshot.previous) {
      for (const [table, columns] of Object.entries(tables)) {
        db.run(`DELETE FROM ${table} WHERE zone=?`, [id]);
        const params = columns
          .split(',')
          .map(() => '?')
          .join(',');
        const insert = db.prepare(`INSERT INTO ${table}(zone,${columns}) VALUES (?,${params})`);
        for (const row of snapshot.rows[table] ?? []) insert.run(id, ...row);
      }
    }
    db.run('INSERT OR REPLACE INTO pocket_checkpoint VALUES (?,?)', [id, snapshot.epoch]);
  })();
}
