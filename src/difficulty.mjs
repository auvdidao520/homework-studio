// Exact labels accepted by classroom learning; English labels are legacy-compatible.
const MAP = Object.freeze({基础:'easy',中等:'medium',困难:'hard',easy:'easy',medium:'medium',hard:'hard'});
export const masteryDifficulty = value => typeof value === 'string' && Object.hasOwn(MAP,value) ? MAP[value] : '';
