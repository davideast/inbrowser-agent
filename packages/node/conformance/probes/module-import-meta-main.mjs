console.log(
  JSON.stringify({
    type: typeof import.meta.main,
    value: import.meta.main ?? null,
  }),
);
