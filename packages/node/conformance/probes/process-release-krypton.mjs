console.log(
  JSON.stringify({
    name: process.release.name,
    lts: process.release.lts ?? null,
    sourceUrl: process.release.sourceUrl ?? null,
    headersUrl: process.release.headersUrl ?? null,
  }),
);
