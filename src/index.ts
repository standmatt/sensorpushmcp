import { buildApp } from './app';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '127.0.0.1';

const app = buildApp();

// The SensorPush login now lives only inside the client; drop it from the
// environment so nothing that dumps env (a crash reporter, a child process) sees it.
delete process.env.SENSORPUSH_PASSWORD;
delete process.env.SENSORPUSH_PASSWORD_B64;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    app.log.info(`${signal} received, shutting down`);
    void app.close().then(() => process.exit(0));
  });
}

app.listen({ port: PORT, host: HOST }).catch((err: unknown) => {
  app.log.error(err);
  process.exit(1);
});
