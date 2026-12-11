'use strict';

/**
 * 测试专用启动器：在未安装 better-sqlite3 原生绑定的环境（例如仅带 Electron Node 的开发机）中，
 * 用内置 node:sqlite 兼容层启动真实 HTTP 服务，从而端到端验证导入接口。
 *
 * 仅覆盖 server.js 实际使用的 better-sqlite3 API（pragma/exec/prepare/transaction），
 * 生产镜像仍使用 better-sqlite3，不加载本文件。
 */

const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const originalLoad = Module._load;

class NodeSqliteCompatDatabase {
  constructor(fileName) {
    this.inner = new DatabaseSync(fileName);
  }

  pragma(statement) {
    this.inner.exec(`PRAGMA ${statement}`);
  }

  exec(sql) {
    this.inner.exec(sql);
  }

  prepare(sql) {
    const statement = this.inner.prepare(sql);
    return {
      run: (...args) => statement.run(...args),
      get: (...args) => statement.get(...args),
      all: (...args) => statement.all(...args),
    };
  }

  transaction(fn) {
    return (...args) => {
      this.inner.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(...args);
        this.inner.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.inner.exec('ROLLBACK'); } catch { /* 事务可能已自动回滚。 */ }
        throw error;
      }
    };
  }

  close() {
    this.inner.close();
  }
}

Module._load = function loadWithSqliteCompat(request, parent, isMain) {
  if (request === 'better-sqlite3') return NodeSqliteCompatDatabase;
  return originalLoad.call(this, request, parent, isMain);
};

require('../server.js');
