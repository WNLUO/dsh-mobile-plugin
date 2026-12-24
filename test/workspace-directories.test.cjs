// 0.4 工作区环境：0.3 单目录与 0.4 多目录两代形状的统一读取守卫。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createApiProxy } = require('../lib/mobile/host-bridge.js');
const { buildWorkspacesBody } = require('../lib/mobile/workspaces.js');
const { workspaceListViaFollow } = require('../lib/mobile/host-bridge/shims.js');
const {
  withWorkspaceDirectories,
  registryWorkspaceDirectories,
  workspacePathsOf,
} = require('../lib/mobile/workspace-directories.cjs');

function runtime(registry, frames = []) {
  const gateway = { async stream() { return Readable.from(frames); } };
  const services = { workspaceRegistry: registry, typertGateway: gateway };
  const ctx = { get: (key) => services[key], logger: { warn() {} } };
  ctx.apiProxy = createApiProxy(ctx);
  return ctx;
}

test('0.3 基线没有 environments：原样返回，不多出 directories', () => {
  const baseline = {
    items: [{ workspaceId: 'w1', path: '/ws/one', title: '一', sessionIds: [], createdAt: '', updatedAt: '' }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  assert.equal(withWorkspaceDirectories(baseline), baseline);
});

test('目录名末尾的空格原样保留，不被 trim 改写', () => {
  const baseline = {
    items: [{ workspaceId: 'w1', defaultEnvironmentId: 'e1', path: '/ws/one ', title: '一', sessionIds: [], createdAt: '', updatedAt: '' }],
    environments: [{ environmentId: 'e1', resources: [{ kind: 'dir', path: '/ws/one ' }, { kind: 'dir', path: '/extra/lib ' }] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  const result = withWorkspaceDirectories(baseline);
  assert.deepEqual(result.items[0].directories, ['/ws/one ', '/extra/lib ']);
  assert.deepEqual(workspacePathsOf(result.items[0]), ['/ws/one ', '/extra/lib ']);
});

test('0.4 基线 environments 与 items 同层：按 defaultEnvironmentId 补上全部目录', () => {
  const baseline = {
    items: [
      { workspaceId: 'w1', defaultEnvironmentId: 'e1', path: '/ws/one', title: '一', sessionIds: [], createdAt: '', updatedAt: '' },
      { workspaceId: 'w2', defaultEnvironmentId: 'e2', path: '/ws/two', title: '二', sessionIds: [], createdAt: '', updatedAt: '' },
    ],
    environments: [
      { environmentId: 'e1', resources: [{ kind: 'dir', path: '/ws/one' }, { kind: 'dir', path: '/extra/lib' }] },
      { environmentId: 'e2', resources: [{ kind: 'dir', path: '/ws/two' }] },
    ],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  const result = withWorkspaceDirectories(baseline);
  assert.deepEqual(result.items[0].directories, ['/ws/one', '/extra/lib']);
  assert.deepEqual(result.items[1].directories, ['/ws/two']);
  assert.equal(result.items[0].path, '/ws/one');
});

test('environments 被裁剪或乱序时仍按 defaultEnvironmentId 对齐，不按下标', () => {
  const baseline = {
    items: [
      { workspaceId: 'w1', defaultEnvironmentId: 'e1', path: '/ws/one', title: '一', sessionIds: [], createdAt: '', updatedAt: '' },
      { workspaceId: 'w2', defaultEnvironmentId: 'e2', path: '/ws/two', title: '二', sessionIds: [], createdAt: '', updatedAt: '' },
    ],
    environments: [{ environmentId: 'e2', resources: [{ kind: 'dir', path: '/ws/two' }] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  const result = withWorkspaceDirectories(baseline);
  assert.equal(result.items[0].directories, undefined);
  assert.deepEqual(result.items[1].directories, ['/ws/two']);
});

test('0.4 宿主内部工作区没有 path：从默认环境的资源取主目录与全部目录', () => {
  const environments = {
    get: (id) => id === 'e1'
      ? { resources: [{ kind: 'dir', path: '/ws/one' }, { kind: 'dir', path: '/extra/lib' }] }
      : undefined,
  };
  const registry = {
    list: () => [{ id: 'w1', defaultEnvironmentId: 'e1', title: '一', sessionIds: [], createdAt: '', updatedAt: '' }],
    environments,
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  assert.deepEqual(registryWorkspaceDirectories(registry, registry.list()[0]), ['/ws/one', '/extra/lib']);
  const ctx = runtime(registry);
  const read = workspaceListViaFollow(ctx);
  return read.then(({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.value.items[0].path, '/ws/one');
    assert.deepEqual(result.value.items[0].directories, ['/ws/one', '/extra/lib']);
    assert.equal(result.value.items[0].defaultEnvironmentId, 'e1');
  });
});

test('0.3 宿主内部工作区只有 path：保持单目录，不读 environments', () => {
  const registry = {
    list: () => [{ id: 'w1', path: '/ws/one', title: '一', sessionIds: [], createdAt: '', updatedAt: '' }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  const ctx = runtime(registry);
  return workspaceListViaFollow(ctx).then(({ result }) => {
    assert.equal(result.ok, true);
    assert.equal(result.value.items[0].path, '/ws/one');
    assert.equal('directories' in result.value.items[0], false);
    assert.deepEqual(workspacePathsOf(result.value.items[0]), ['/ws/one']);
  });
});

test('buildWorkspacesBody：0.4 投影下发的每条都带 directories，主目录仍在 path', async () => {
  const baseline = {
    items: [{ workspaceId: 'w1', defaultEnvironmentId: 'e1', path: '/ws/one', title: '一', sessionIds: [], createdAt: '', updatedAt: '' }],
    environments: [{ environmentId: 'e1', resources: [{ kind: 'dir', path: '/ws/one' }, { kind: 'dir', path: '/extra/lib' }] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
  const frames = [{ type: 'baseline', value: baseline }];
  const ctx = runtime(null, frames);
  const body = await buildWorkspacesBody(ctx);
  assert.equal(body.ok, true);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].path, '/ws/one');
  assert.deepEqual(body.items[0].directories, ['/ws/one', '/extra/lib']);
  assert.equal(body.items[0].git.isRepo, false);
});
