// Run async jobs at most `max` at a time, in the order they were asked for.
// Used by pdfThumb.js so a page of PDF cards draws two at a time.

export function makeLimiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || !waiting.length) return;
    active++;
    const { job, resolve, reject } = waiting.shift();
    Promise.resolve().then(job).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (job) => new Promise((resolve, reject) => { waiting.push({ job, resolve, reject }); next(); });
}

export const runLimited = makeLimiter(2);
