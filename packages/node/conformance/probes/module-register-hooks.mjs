import * as mod from 'node:module';
console.log(
  JSON.stringify({
    registerHooks: typeof mod.registerHooks,
  }),
);
