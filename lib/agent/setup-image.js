// 2026-12-20：系统镜像改多镜像 + 断点续传 + 四路分片，不再单源 curl 十分钟一刀切。
'use strict';

/**
 * 一键搭建要用的 Alpine cloud 镜像：固定版本、固定 sha512、固定大小。
 *
 * 国内几个大站都镜像同一份文件，字节一致，所以换源可以直接接着下；大小与 sha512 一起校验，
 * 某个站回网页或半截文件时当场否掉换下一个。预取和部署两条路都用这里的同一份实现。
 */

const { downloadFromSources, sha512, sizeOf } = require('../shared/mirror-download.cjs');

const IMAGE_NAME = 'alpine-3.24.3-x86_64-cloudinit-r0.qcow2';
const IMAGE_SIZE = 157810688;
const IMAGE_SHA512 = 'cf1b95fb4b77d32a9e5c3d02290e203f24907550192fe21819e1abaa28541dab3fe025aa2afa1b952773e3d8e6ea5593bc2e6bfcf398bff886fe5c6f2785f308';
const IMAGE_PATH = 'alpine/v3.24/releases/cloud';
const IMAGE_SOURCES = [
  `https://mirrors.tuna.tsinghua.edu.cn/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://mirrors.nju.edu.cn/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://mirrors.bfsu.edu.cn/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://mirrors.aliyun.com/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://mirrors.huaweicloud.com/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://mirrors.cloud.tencent.com/${IMAGE_PATH}/${IMAGE_NAME}`,
  `https://dl-cdn.alpinelinux.org/${IMAGE_PATH}/${IMAGE_NAME}`,
];
const PARALLEL_PARTS = 4;

/** 本机已有的那份是否就是我们要的（大小先过、再算 sha512，避免每次白算 150MB）。 */
async function imageReady(file) {
  if (sizeOf(file) !== IMAGE_SIZE) return false;
  try { return (await sha512(file)) === IMAGE_SHA512; } catch { return false; }
}

/**
 * 确保 targetPath 是一份校验通过的镜像；已就绪直接返回。
 * onProgress 收到 { downloadedBytes, totalBytes }，由下载层节流。
 */
async function ensureImageFile(targetPath, { fetchImpl, onProgress } = {}) {
  if (await imageReady(targetPath)) return { ok: true, cached: true };
  const result = await downloadFromSources({
    sources: IMAGE_SOURCES,
    targetPath,
    expectedSize: IMAGE_SIZE,
    expectedSha512: IMAGE_SHA512,
    fetchImpl,
    onProgress,
    parallel: PARALLEL_PARTS,
    label: '系统镜像',
  });
  return result;
}

module.exports = { IMAGE_NAME, IMAGE_SIZE, IMAGE_SHA512, IMAGE_SOURCES, ensureImageFile, imageReady };
