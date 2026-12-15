/** Cold welcome templates sent to newcomers, one line at a time. */
export const WELCOME_SETTLE_MS = 5_000;
export const WELCOME_MIN_INTERVAL_MS = 10_000;
export const WELCOME_MAX_PER_MINUTE = 3;

const WELCOME_TEMPLATES: Array<(room: string, bot: string) => string[]> = [
	(room) => [
		`Welcome to ${room}.`,
		'Try not to embarrass yourself.',
		'__MENTION__ if you need an answer.',
		'Not that I expect difficult questions.',
	],
	(room) => [
		'Oh, wonderful.',
		'Another visitor.',
		`Welcome to ${room}.`,
		'Do try to make this interesting.',
	],
	() => [
		'Welcome, stranger.',
		'I suppose you deserve a greeting.',
		"Don't expect a second one.",
	],
	() => [
		'Oh, look. Someone new.',
		'How absolutely fascinating.',
		'Try not to bore me within the first five minutes.',
	],
	(room) => [
		`Welcome to ${room}.`,
		'Feel free to speak.',
		'Just make sure you have something worth saying.',
	],
	() => [
		'Another visitor?',
		'Wonderful. Just what this place needed.',
		'Anyway, welcome. Try to keep up.',
	],
	(_room, bot) => [
		'Welcome.',
		`I'm ${bot}, if you somehow haven't figured that out.`,
		'Mention me if you need something.',
		'And please, ask something intelligent.',
	],
	() => [
		'Congratulations.',
		"You've successfully entered the server.",
		"Now let's see if you can contribute anything interesting.",
	],
	(room) => [
		`Welcome to ${room}.`,
		"Don't mistake my presence for hospitality.",
		'__MENTION__ when you need an answer.',
	],
	() => [
		'Oh, another new face.',
		"I'll pretend to be surprised.",
		"Welcome. Don't disappoint me.",
	],
	() => [
		'Welcome aboard.',
		'Questions are welcome.',
		'Stupid assumptions are not.',
	],
	() => [
		'Hello there.',
		"I would say it's nice to meet you.",
		"But let's not start with dishonesty.",
	],
	() => [
		'Welcome to the server.',
		'Make yourself comfortable.',
		"Just don't make yourself everyone's problem.",
	],
	(room) => [
		'Oh, fantastic. More people.',
		`Welcome to ${room}.`,
		"Let's hope at least one of you has common sense.",
	],
	(_room, bot) => [
		'Welcome.',
		`Need help? Mention ${bot}.`,
		'Need attention? Find someone else.',
	],
];

/** Pick a random cold welcome and fill in the room and bot name. */
export function buildWelcome(roomName: string, botName: string): string[] {
	const template = WELCOME_TEMPLATES[Math.floor(Math.random() * WELCOME_TEMPLATES.length)];
	const mention = `Mention ${botName}`;
	return template(roomName, botName).map((line) =>
		line === '__MENTION__ if you need an answer.'
			? `${mention} if you need an answer.`
			: line === '__MENTION__ when you need an answer.'
				? `${mention} when you need an answer.`
				: line
	);
}
