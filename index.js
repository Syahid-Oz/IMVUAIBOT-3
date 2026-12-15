/**
 * Hosting entry point.
 * Bot-Hosting runs `node index.js` by default, so start the TypeScript bot
 * through ts-node from here. `npm start` uses src/index.ts directly.
 */
require('ts-node').register({
	transpileOnly: true,
	project: 'tsconfig.base.json',
});
require('./src/index.ts');
