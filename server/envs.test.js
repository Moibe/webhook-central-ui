// Lista única de ambientes (shared/envs.js), la que comparten el servidor y la UI.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ENVS, ENV_IDS, appBase, envRank, envOf } from '../shared/envs.js';

describe('ambientes', () => {
  it('van en orden de avance y solo Test es opcional', () => {
    assert.deepEqual(ENV_IDS, ['dev', 'test', 'staging', 'prod']);
    assert.deepEqual(ENVS.filter((e) => e.optional).map((e) => e.id), ['test']);
  });

  it('appBase quita el ambiente del id, con guion o guion bajo', () => {
    for (const id of ['app', 'app_dev', 'app-dev', 'app_test', 'app-test', 'app_staging', 'app-staging']) assert.equal(appBase(id), 'app', id);
  });

  it('appBase no toca ids que solo contienen esas letras', () => {
    for (const id of ['latest', 'apptest', 'test_app', 'dev', 'test', 'app_prod', 'app_testing']) assert.equal(appBase(id), id);
  });

  it('envRank ordena las instancias de una app de Dev a Prod', () => {
    const ids = ['app', 'app_staging', 'app-test', 'app_dev'];
    assert.deepEqual(ids.sort((a, b) => envRank(a) - envRank(b)), ['app_dev', 'app-test', 'app_staging', 'app']);
  });

  it('envOf: sin env o con uno desconocido cuenta como dev', () => {
    for (const env of ENV_IDS) assert.equal(envOf({ env }), env);
    assert.equal(envOf({}), 'dev');
    assert.equal(envOf({ env: 'qa' }), 'dev');
  });
});
