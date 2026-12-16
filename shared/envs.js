// Ambientes de las apps, en el orden en que avanza un cambio. Única lista: la usan el servidor y la UI.
// Son los mismos para todos los proyectos; ninguno es obligatorio para una app.
//   optional: su pestaña solo aparece cuando alguna app (de las que ve el usuario) lo usa
//   short: cómo se abrevia en las etiquetas de la columna Ambientes
// Al agregar uno, darle también sus colores en Dashboard.svelte (.env-<id> y .chip-<id>).
export const ENVS = [
  { id: 'dev', label: 'Dev' },
  { id: 'test', label: 'Test', optional: true },
  { id: 'staging', label: 'Staging', short: 'Stag' },
  { id: 'prod', label: 'Prod' },
];

export const ENV_IDS = ENVS.map((e) => e.id);

// Prod no lleva sufijo: nexus_back_dev, nexus_back_test, nexus_back_staging y nexus_back son la misma app
const SUFFIX = new RegExp(`[-_](${ENV_IDS.filter((id) => id !== 'prod').join('|')})$`);

// Id de la app sin el ambiente
export const appBase = (id) => String(id).replace(SUFFIX, '');

// Posición del ambiente que dice el id (dev 0 … prod al final)
export const envRank = (id) => ENV_IDS.indexOf(String(id).match(SUFFIX)?.[1] ?? 'prod');

// Ambiente de una entrada de apps.json; sin `env` (o con uno desconocido) cuenta como dev
export const envOf = (app) => (ENV_IDS.includes(app.env) ? app.env : 'dev');
