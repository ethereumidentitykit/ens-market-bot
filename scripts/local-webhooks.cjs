const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('dotenv');

const root = resolve(__dirname, '..');
const bot = { ...parse(readFileSync(resolve(root, '.env'))), ...process.env };
const args = process.argv.slice(2);
const status = args.length === 1 && args[0] === '--status';
if (args.length && !status) throw new Error('Usage: npm run webhooks:local [-- --status]');

const source = process.env.SOURCE_MODE || 'rpc';
if (!['rpc', 'grails'].includes(source)) throw new Error('SOURCE_MODE must be rpc or grails');
const env = { ...process.env, SOURCE_MODE: source, BOT_BASE_URL: 'http://localhost:' + (bot.PORT || '3000'), DELIVERY_MODE: 'live' };

if (source === 'rpc') {
  env.DATABASE_URL = bot.POSTGRES_URL || bot.DATABASE_URL;
  if (!env.DATABASE_URL) throw new Error("Set POSTGRES_URL in the bot's .env to the database printed by npm run db:local");
  const db = new URL(env.DATABASE_URL);
  const host = db.searchParams.get('host') || db.hostname;
  if (!host.startsWith('/') && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) {
    throw new Error("Local scanning requires a local bot database. Set POSTGRES_URL to the database printed by npm run db:local.");
  }
}

if (!status) {
  for (const kind of ['SALES', 'REGISTRATIONS', 'RENEWALS']) {
    const key = 'GRAILS_WEBHOOK_SECRET_' + kind;
    const legacy = 'QUICKNODE_SECRET_' + kind;
    const secret = bot[key] || bot[legacy];
    if (!secret) throw new Error('Set ' + key + " in the bot's .env to a random shared signing key");
    env[key] = secret;
    env[legacy] = secret; // Also works with a worker checkout using the original variable names.
  }
}

process.chdir(resolve(root, '../grails-webhooks'));
console.log(source === 'rpc' ? 'Source: Ethereum RPC scanner. Queue: bot local PostgreSQL.' :
  'Source: Grails indexer queue. The indexer must enqueue market webhook candidates.');
if (!status) console.log('Delivering to ' + env.BOT_BASE_URL);
const entry = status ? ['src/ops.js', 'status'] : ['src/main.js'];
process.execve(process.execPath, [process.execPath, '--env-file-if-exists=.env', ...entry], env);
