import { create, all } from 'mathjs';

const math = create(all, {
  number: 'number',
  precision: 14,
});

const LIMITED_EVAL = math.evaluate;

function formatValue(val) {
  if (val === undefined || val === null) return 'undefined';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return String(val);
    return math.format(val, { precision: 12 });
  }
  return math.format(val, { precision: 12 });
}

export function normalizeMathExpression(expr) {
  return String(expr || '')
    .trim()
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/π/g, 'pi')
    .replace(/√\s*\(/g, 'sqrt(')
    .replace(/√\s*(\d+(?:\.\d+)?)/g, 'sqrt($1)')
    .replace(/\b(\d+(?:\.\d+)?)\s*%\s*(?:de|of)\s*(\d+(?:\.\d+)?)/gi, '(($1 / 100) * $2)')
    .replace(/(\d),(\d)/g, '$1.$2');
}

export function evaluateMath(expression) {
  const normalized = normalizeMathExpression(expression);
  if (!normalized || normalized.length > 300) {
    return { ok: false, error: 'Expression vide ou trop longue.' };
  }
  if (/\b(import|createUnit|evaluate|parse|simplify|compile|help)\s*\(/i.test(normalized)) {
    return { ok: false, error: 'Fonction non autorisée dans le module de calcul.' };
  }

  try {
    const rawResult = LIMITED_EVAL(normalized);
    return {
      ok: true,
      expression: normalized,
      result: formatValue(rawResult),
    };
  } catch (err) {
    return { ok: false, error: `Calcul impossible : ${err.message}` };
  }
}

export function convertUnits(value, fromUnit, toUnit) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return { ok: false, error: 'Valeur numérique invalide.' };
  }
  try {
    const unitVal = math.unit(num, String(fromUnit).trim());
    const converted = unitVal.to(String(toUnit).trim());
    return {
      ok: true,
      input: `${num} ${fromUnit}`,
      output: math.format(converted, { precision: 10 }),
    };
  } catch (err) {
    return { ok: false, error: `Conversion impossible : ${err.message}` };
  }
}

export function computeDerivative(expression, variable = 'x') {
  const normalized = normalizeMathExpression(expression);
  const v = String(variable || 'x').trim();
  if (!/^[a-zA-Z]$/.test(v)) {
    return { ok: false, error: 'Variable de dérivation invalide (une seule lettre attendue).' };
  }
  try {
    const derivative = math.derivative(normalized, v);
    const simplified = math.simplify(derivative);
    return {
      ok: true,
      expression: normalized,
      variable: v,
      derivative: simplified.toString(),
    };
  } catch (err) {
    return { ok: false, error: `Dérivation impossible : ${err.message}` };
  }
}

export function computeStatistics(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { ok: false, error: 'Liste de nombres vide.' };
  }
  const nums = values.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) {
    return { ok: false, error: 'Toutes les valeurs doivent être des nombres valides.' };
  }
  try {
    return {
      ok: true,
      count: nums.length,
      sum: formatValue(math.sum(nums)),
      mean: formatValue(math.mean(nums)),
      median: formatValue(math.median(nums)),
      min: formatValue(math.min(nums)),
      max: formatValue(math.max(nums)),
      std: formatValue(nums.length > 1 ? math.std(nums) : 0),
      variance: formatValue(nums.length > 1 ? math.variance(nums) : 0),
    };
  } catch (err) {
    return { ok: false, error: `Calcul statistique impossible : ${err.message}` };
  }
}
