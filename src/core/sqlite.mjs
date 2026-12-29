// Node's own SQLite, without the warning that some versions print about it. At every command, that reads like a fault of this program.
const { emitWarning } = process;
process.emitWarning = (warning, ...rest) => { if (!/SQLite is an experimental feature/.test(String(warning?.message ?? warning))) emitWarning.call(process, warning, ...rest); };
export const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
process.emitWarning = emitWarning;
