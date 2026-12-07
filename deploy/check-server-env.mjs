// Локальная проверка EnvironmentFile перед запуском; сеть и БД не используются.
const env = process.env;
const fail = (name) => { throw new Error(`Небезопасная или незаполненная переменная ${name}`); };
const secret = (name, minimum = 32) => {
  const value = env[name] ?? '';
  if (/^__[A-Z0-9_]+__$/.test(value) || Buffer.byteLength(value, 'utf8') < minimum) fail(name);
  return value;
};
try {
  if (secret('REZHIM_JWT_SECRET') === secret('REZHIM_SETUP_TOKEN')) fail('REZHIM_SETUP_TOKEN');
  for (const [name, expected] of Object.entries({
    REZHIM_HOST: '127.0.0.1', REZHIM_PORT: '8787', REZHIM_DB: '/var/lib/rezhim/rezhim.sqlite',
    REZHIM_ALLOW_LOOPBACK_SETUP: 'false', REZHIM_TRUST_PROXY: 'true', REZHIM_PUSH_ALLOW_PRIVATE_ENDPOINTS: 'false',
  })) if (env[name] !== expected) fail(name);
  const origins = (env.REZHIM_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim());
  if (!origins.includes('https://glazkam.ru') || origins.some((v) => !['https://glazkam.ru', 'https://localhost'].includes(v))) fail('REZHIM_ALLOWED_ORIGINS');
  if (!['true', 'false'].includes(env.REZHIM_PUSH_ENABLED ?? '')) fail('REZHIM_PUSH_ENABLED');
  if (!['true', 'false'].includes(env.REZHIM_PUSH_WORKER ?? '')) fail('REZHIM_PUSH_WORKER');
  if (env.REZHIM_PUSH_WORKER === 'true' && env.REZHIM_PUSH_ENABLED !== 'true') fail('REZHIM_PUSH_WORKER');
  const publicUrl = env.REZHIM_PUBLIC_URL ?? '';
  if (publicUrl && publicUrl !== 'https://glazkam.ru/api') fail('REZHIM_PUBLIC_URL');
  if ((env.REZHIM_TURN_URLS ?? '') !== '') {
    secret('REZHIM_TURN_USERNAME', 1);
    secret('REZHIM_TURN_CREDENTIAL', 8);
  }
  if (env.REZHIM_PUSH_ENABLED === 'true') {
    if (!/^[A-Za-z0-9_-]{87}$/.test(secret('REZHIM_VAPID_PUBLIC_KEY'))) fail('REZHIM_VAPID_PUBLIC_KEY');
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret('REZHIM_VAPID_PRIVATE_KEY'))) fail('REZHIM_VAPID_PRIVATE_KEY');
    const subject = env.REZHIM_VAPID_SUBJECT ?? '';
    if (subject.includes('__') || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)) fail('REZHIM_VAPID_SUBJECT');
  }
} catch (error) {
  // Только имя проблемной переменной: значения секретов не попадают в журнал.
  console.error(error instanceof Error ? error.message : 'Ошибка проверки серверного окружения');
  process.exitCode = 1;
}
