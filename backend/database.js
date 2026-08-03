const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'topology.db');

if (process.env.DB_PATH) {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

class Database {
  constructor() {
    this.ready = new Promise((resolve, reject) => {
      this.db = new sqlite3.Database(DB_PATH, async (err) => {
        if (err) {
          console.error('Failed to open database:', err.message);
          reject(err);
        } else {
          console.log('Connected to SQLite database');
          try {
            await this.initTables();
            console.log('Database tables initialized');
            resolve(this);
          } catch (e) {
            reject(e);
          }
        }
      });
    });
  }

  async waitReady() {
    return this.ready;
  }

  async initTables() {
    const tables = [
      `CREATE TABLE IF NOT EXISTS subnets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cidr TEXT NOT NULL,
        color TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        hostname TEXT NOT NULL,
        ip TEXT NOT NULL,
        type TEXT NOT NULL,
        ports INTEGER NOT NULL,
        subnet TEXT,
        x REAL,
        y REAL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        bandwidth INTEGER NOT NULL DEFAULT 100,
        broken INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        device_id TEXT,
        link_id TEXT,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        time TEXT NOT NULL,
        acknowledged INTEGER DEFAULT 0,
        closed INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS traffic_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        link_id TEXT NOT NULL,
        utilization REAL NOT NULL,
        timestamp TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS topology_snapshots (
        id TEXT PRIMARY KEY,
        name TEXT,
        snapshot_data TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    ];

    for (const sql of tables) {
      try {
        await this.run(sql);
      } catch (err) {
        console.error('Table creation error:', err.message);
      }
    }

    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_alerts_time ON alerts(time)',
      'CREATE INDEX IF NOT EXISTS idx_traffic_link_time ON traffic_samples(link_id, timestamp)',
      'CREATE INDEX IF NOT EXISTS idx_snapshots_time ON topology_snapshots(created_at)'
    ];

    for (const sql of indexes) {
      try {
        await this.run(sql);
      } catch (err) {
        console.error('Index creation error:', err.message);
      }
    }
  }

  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function(err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  }

  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }

  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }

  close() {
    return new Promise((resolve, reject) => {
      this.db.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

const db = new Database();
module.exports = db;
