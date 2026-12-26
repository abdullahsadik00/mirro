// Dev: all backend services + Vite with HMR on http://localhost:5173 (eval hooks on).
process.env.EVAL_HOOKS ??= '1'
process.argv.push('--vite')
await import('./start-all.js')
