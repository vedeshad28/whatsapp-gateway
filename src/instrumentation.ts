/** Called once by Next.js when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    const { startWorker } = await import('@/lib/background/worker');
    startWorker();
  }
}
