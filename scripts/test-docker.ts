/**
 * npm run test:docker [-- <playwright args>]
 * Runs the suite against the self-hosted Toolshop (npm run toolshop:up) instead of the public site.
 * Sets the URLs here because env-var syntax differs between Windows and Linux shells.
 */
import { spawnSync } from 'node:child_process';

const run = spawnSync('npx', ['playwright', 'test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, BASE_URL: 'http://localhost:4200', API_URL: 'http://localhost:8091' },
});
process.exit(run.status ?? 1);
