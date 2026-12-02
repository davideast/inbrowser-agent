import fs from 'node:fs';

const log = [];
let beforeExitCount = 0;

process.on('uncaughtExceptionMonitor', (err, origin) => {
  log.push(`monitor:${err.message}:${origin}`);
});

process.on('uncaughtException', (err, origin) => {
  log.push(`uncaught:${err.message}:${origin}`);
  process.setUncaughtExceptionCaptureCallback((captured) => {
    log.push(`captured:${captured.message}`);
    process.setUncaughtExceptionCaptureCallback(null);
  });
  setTimeout(() => {
    throw new Error('via-capture');
  }, 0);
});

const rejected = Promise.reject(new Error('late'));

process.on('unhandledRejection', (reason) => {
  log.push(`unhandled:${reason.message}`);
  setTimeout(() => {
    rejected.catch(() => {});
  }, 0);
});

process.on('rejectionHandled', () => {
  log.push('handled');
  setTimeout(() => {
    throw new Error('boom');
  }, 0);
});

process.on('beforeExit', (code) => {
  beforeExitCount++;
  log.push(`beforeExit:${beforeExitCount}:${code}`);
  if (beforeExitCount === 1) {
    setTimeout(() => {
      log.push('resumed');
    }, 0);
  }
});

process.on('exit', (code) => {
  log.push(`exit:${code}`);
  fs.writeSync(
    1,
    `${JSON.stringify({
      log,
      beforeExitCount,
      hasCaptureAtExit: process.hasUncaughtExceptionCaptureCallback(),
    })}\n`,
  );
});
