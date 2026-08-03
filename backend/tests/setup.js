'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsb-topo-test-'));
process.env.DB_PATH = path.join(tempDir, 'test-topology.db');
process.env.NODE_ENV = 'test';
process.env.PORT = '0';
