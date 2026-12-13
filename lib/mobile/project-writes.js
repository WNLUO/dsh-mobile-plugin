'use strict';

/**
 * 项目写入暂停的对外出口：`GET / POST /api/mobile/v1/project/writes`。
 *
 * `pauseProjectWrites` / `resumeProjectWrites` 语义是对的，但此前**零调用方**：手机上看不到、
 * 点不到。这条路由把它接到 App 右栏文件浏览器工具栏那颗「暂停写入」上 —— 写就发生在那一页。
 *
 * 只切「插件自己发起的写」的**排队行为**，不落盘任何文件、不碰模型在宿主里跑的工具；所以它不归
 * `files.write`（只读设备点了也不会写出任何东西）。暂停状态是进程内的，插件重载后自动恢复「不
 * 暂停」。`path` 只当队列键（项目目录的绝对路径），拼错最多是「暂停了一个不存在的队列」。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const {
  pauseProjectWrites, resumeProjectWrites, isProjectPaused,
} = require('./project-write-queue.js');

/**
 * GET /api/mobile/v1/project/writes?path=…（token）→ { ok, path, paused }
 *
 * `path` 必填：暂停是按项目目录算的，没有「全局」那一档 —— 一个全局开关会让用户以为
 * 「整个电脑都不写了」，而实际被挡住的只有这个项目里那三个插件写接口。
 */
async function handleProjectWrites(_ctx, req, res) {
  const url = new URL(req.url || '/', 'http://x');
  const path = (url.searchParams.get('path') || '').trim();

  if (req.method === 'GET' || !req.method) {
    if (!path) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 path（项目目录的绝对路径）' } });
    }
    return sendJson(res, 200, { ok: true, path, paused: isProjectPaused(path) });
  }

  const body = await readJsonBody(req, 64 * 1024);
  const bodyPath = body && typeof body.path === 'string' ? body.path.trim() : '';
  if (!bodyPath || typeof body.paused !== 'boolean') {
    return sendJson(res, 400, {
      ok: false,
      error: { code: 'bad-request', message: '需要 { path, paused: true|false }' },
    });
  }
  if (body.paused) pauseProjectWrites(bodyPath);
  else resumeProjectWrites(bodyPath);
  sendJson(res, 200, { ok: true, path: bodyPath, paused: isProjectPaused(bodyPath) });
}

module.exports = { handleProjectWrites };
