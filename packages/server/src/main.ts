import { startServer } from './index.js';

const projectDir = process.env.SLIPWAY_PROJECT ?? process.cwd();
const port = Number(process.env.SLIPWAY_PORT ?? 4177);

startServer({ projectDir, port }).then(({ url }) => {
  console.log(`slipway server on ${url} (project: ${projectDir})`);
});
