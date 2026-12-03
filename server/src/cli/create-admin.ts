/**
 * Protected command-line bootstrap for the first System Administrator.
 * Requires shell access to the server (and therefore to DATABASE_URL). Creates the account only
 * when no account exists yet, unless --additional is passed explicitly.
 *
 *   docker compose exec app node dist/src/cli/create-admin.js
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { migrate } from '../db/migrate.js';
import { advisoryLock, closePool, initPool, one, tx } from '../db/pool.js';
import { audit, securityEvent } from '../lib/audit.js';
import { passwordProblem } from '../lib/crypto.js';
import { createUserRecord } from '../services/users.js';

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const out = rl as any;
      out._writeToOutput = (s: string) => {
        if (s.includes(question)) process.stdout.write(s);
        else if (s === '\r\n' || s === '\n') process.stdout.write('\n');
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function main() {
  const url = process.env.DATABASE_URL ?? (process.env.DATABASE_URL_FILE ? readFileSync(process.env.DATABASE_URL_FILE, 'utf8').trim() : undefined);
  if (!url) throw new Error('DATABASE_URL (or DATABASE_URL_FILE) is not set.');
  const additional = process.argv.includes('--additional');
  await migrate(url, () => {});
  initPool(url, 2);
  const existing = await one<{ n: number }>((await import('../db/pool.js')).db(), 'SELECT count(*)::int AS n FROM users');
  if (existing!.n > 0 && !additional) {
    console.error('Accounts already exist. Use --additional to add another administrator deliberately.');
    process.exitCode = 1;
    return;
  }
  console.log('Create a Fresh Choice system administrator.\n');
  const employeeNumber = z.string().regex(/^[A-Za-z0-9._-]{1,32}$/).parse(await ask('Employee number / login ID: '));
  const firstName = z.string().min(1).max(80).parse(await ask('First name: '));
  const lastName = z.string().min(1).max(80).parse(await ask('Last name: '));
  const emailRaw = await ask('Email (optional, used for password reset): ');
  const email = emailRaw ? z.string().email().parse(emailRaw) : null;
  const password = await ask('Password (min. 10 characters): ', true);
  const problem = passwordProblem(password, { employeeNumber, email });
  if (problem) throw new Error(problem);
  if ((await ask('Repeat password: ', true)) !== password) throw new Error('The passwords do not match.');

  const id = await tx(async (c) => {
    await advisoryLock(c, 'setup', 'first-run');
    const n = await one<{ n: number }>(c, 'SELECT count(*)::int AS n FROM users');
    if (n!.n > 0 && !additional) throw new Error('An account was created in the meantime.');
    const u = await createUserRecord(c, { employeeNumber, firstName, lastName, email, roles: ['system_admin'], createdBy: null, password });
    await audit(c, { actorId: u.id, action: 'setup.admin_created_cli', entityType: 'user', entityId: u.id });
    await securityEvent(c, { userId: u.id, type: 'admin_created_cli' });
    return u.id;
  });
  console.log(`\nAdministrator created (id ${id}). Sign in with "${employeeNumber}" and add your branches under Branches.`);
}

main()
  .catch((err) => {
    console.error(`Error: ${err instanceof z.ZodError ? err.issues[0].message : err.message}`);
    process.exitCode = 1;
  })
  .finally(() => closePool());
