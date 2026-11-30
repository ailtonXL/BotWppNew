import { execSync } from 'node:child_process';

/**
 * Prepara o banco de testes (TEST_DATABASE_URL). Sem ele, os testes de integração são ignorados.
 */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    console.warn('\n[testes] TEST_DATABASE_URL não definido: testes de integração serão ignorados.\n');
    return;
  }
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'inherit',
  });
}
