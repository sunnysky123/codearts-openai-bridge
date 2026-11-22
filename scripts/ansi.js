// 终端着色小工具（start.js / doctor.js 共用）
const enabled = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;

const paint = (code, text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const red = (s) => paint('31', s);
export const green = (s) => paint('32', s);
export const yellow = (s) => paint('33', s);
export const dim = (s) => paint('2', s);
export const bold = (s) => paint('1', s);