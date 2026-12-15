// /api/informesuro/extract — usa Claude Sonnet 4.6 para extraer datos
// estructurados del texto libre del médico. Análogo a la llamada a Gemini
// de la app Streamlit, pero con Claude.

import { authenticate } from '../../lib/auth.js';
import { formatRut } from '../../lib/rut.js';

export const config = { maxDuration: 30 };

const CLAUDE_MODEL = 'claude-sonnet-4-6';

// Extrae un RUT chileno directamente del texto transcrito, de forma
// determinista (no depende de que la IA lo separe). Un RUT tiene formato
// fijo: cuerpo de dígitos (con o sin puntos) + guion + dígito verificador
// (0-9 o K). Más fiable que el LLM para este dato puntual.
function extractRutFromText(text) {
    const re = /(\d[\d.\s]{5,11}\d)\s*-\s*([\dkK])/gi;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        const candidate = formatRut(m[1] + m[2]);
        if (candidate) return candidate;
    }
    return '';
}

// Modo "basics": extrae solo datos básicos del paciente (nombre, RUT, edad)
// para el dictado por voz de informesuro y uroatlas. Reconoce el RUT por su
// formato numérico, no por la palabra hablada.
const BASICS_SYSTEM_PROMPT = `Eres un asistente que extrae los datos básicos del paciente del texto libre que dicta un médico urólogo en Chile.

Devuelve SOLO un JSON válido (sin markdown, sin comentarios, sin texto alrededor) con esta estructura exacta:

{
  "nombre": "string — nombre completo del paciente si se menciona; '' si no.",
  "rut": "string — el número de identificación del paciente (RUT/cédula) tal como aparezca; '' si no se menciona.",
  "edad": "string — edad en años como número (ej. '65'); '' si no se menciona."
}

REGLAS:
1. Devuelve EXCLUSIVAMENTE el JSON, parseable directamente con JSON.parse().
2. El RUT/cédula: reconócelo por su FORMATO (un número de 7 a 8 dígitos seguido de un dígito verificador que puede ser 0-9 o la letra K). El médico puede llamarlo "RUT", "run", "carnet", "cédula", "rol", "identificación", o incluso la transcripción puede escribir "Ruth" — todos significan lo mismo. Extrae el número aunque la palabra esté mal transcrita. Si no hay ningún número con forma de RUT, usa ''.
3. NO inventes datos. Si algo no se menciona, usa ''.
4. La edad es solo el número de años (sin la palabra "años").`;

const SYSTEM_PROMPT = `Eres un asistente que extrae datos clínicos estructurados del texto libre que dicta el Dr. Juan Carlos Riera M. (urólogo) para generar un INFORME UROLÓGICO formal en formato chileno.

Recibes un texto libre con información clínica del caso y devuelves SOLO un JSON válido (sin markdown, sin comentarios, sin texto adicional alrededor) con esta estructura exacta:

{
  "paciente": {
    "antecedentes": "string — antecedentes médicos relevantes (HTA, DM2, etc.) separados por coma. Si el médico indica que el paciente NIEGA o NO tiene antecedentes, escríbelo como negativo pertinente (ej. 'Sin antecedentes mórbidos de relevancia'). '—' SOLO si no se menciona en absoluto.",
    "alergias": "string — alergias a medicamentos. Si el médico indica que las niega, escribe el negativo pertinente (ej. 'Niega alergias a medicamentos'). '—' SOLO si no se menciona en absoluto.",
    "quirurgicos": "string — antecedentes quirúrgicos. Si el médico indica que los niega, escribe el negativo pertinente (ej. 'Sin antecedentes quirúrgicos'). '—' SOLO si no se menciona en absoluto.",
    "tabaquismo": "string — estado de tabaquismo (ej. '20 cig/día por 30 años', 'ex tabaquista'). Si el médico indica que no fuma o lo niega, escribe 'No fumador'. '—' SOLO si no se menciona en absoluto."
  },
  "motivo_resumen": "string — un párrafo único en prosa médica formal con el motivo de consulta y resumen clínico del caso. Conserva todos los detalles importantes (síntomas, tiempo de evolución, características). Estilo profesional, sin lenguaje narrativo.",
  "estudios": [
    { "examen": "string — nombre del examen", "resultado": "string — resultado o hallazgo, con valor y unidad cuando aplique" }
  ],
  "diagnosticos": [
    "string — diagnóstico en términos médicos formales"
  ],
  "procedimiento": "string — nombre del procedimiento o conducta propuesta. Si no aplica, string vacío.",
  "justificacion": "string — párrafo justificando la conducta. Si no se dictó, string vacío.",
  "consideraciones": "string — consideraciones adicionales (riesgos, alternativas, expectativas). Si no se dictan, string vacío.",
  "analisis": "string — análisis objetivo del caso si el médico lo dictó. Si no, string vacío."
}

REGLAS:
1. Devuelve EXCLUSIVAMENTE el JSON, sin envolverlo en triple-backtick ni otros marcadores. La respuesta debe poder pasarse directamente a JSON.parse().
2. NO inventes datos clínicos. Si el médico no mencionó algo EN ABSOLUTO, usa "—" o string vacío.
2b. NEGATIVO PERTINENTE: si el médico menciona explícitamente que el paciente NIEGA o NO tiene algo (alergias, cirugías, antecedentes, tabaquismo), NO uses "—": redáctalo como negativo pertinente (ej. "Niega alergias a medicamentos", "Sin antecedentes quirúrgicos", "No fumador"). Reserva "—" únicamente para los datos que el médico no mencionó.
3. NO inventes valores numéricos en estudios. Solo incluye los que el médico dictó.
4. Si el texto del médico habla de un procedimiento sin justificación, deja "justificacion" en "". No fabriques justificaciones.
5. Conserva las cifras y unidades exactas (PSA 4.2 ng/mL, próstata 60 cc, Qmax 11 mL/s, etc.).
6. Términos en español médico chileno. Usa términos técnicos (nicturia, disuria, hematuria, calibre miccional disminuido, etc.) en vez de coloquiales.`;

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    const auth = await authenticate(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY no configurada' });

    let body;
    try { body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(req.body || '{}'); }
    catch { return res.status(400).json({ error: 'JSON inválido' }); }

    const text = (body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Falta el texto clínico' });
    if (text.length > 8000) return res.status(400).json({ error: 'Texto demasiado largo (máx 8000 chars)' });

    const isBasics = body.mode === 'basics';
    const systemPrompt = isBasics ? BASICS_SYSTEM_PROMPT : SYSTEM_PROMPT;
    const maxTokens = isBasics ? 500 : 2000;
    const userContent = isBasics
        ? `Texto dictado:\n\n${text}\n\nDevuelve solo el JSON.`
        : `Texto clínico del médico:\n\n${text}\n\nDevuelve solo el JSON.`;

    try {
        const apiRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
                'x-api-key': apiKey,
                'anthropic-version': '2023-06-01',
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                model: CLAUDE_MODEL,
                max_tokens: maxTokens,
                temperature: 0,
                system: systemPrompt,
                messages: [{ role: 'user', content: userContent }]
            })
        });
        if (!apiRes.ok) {
            const err = await apiRes.text();
            return res.status(apiRes.status).json({ error: `Claude error ${apiRes.status}: ${err}` });
        }
        const data = await apiRes.json();
        let raw = data.content?.[0]?.text || '';
        raw = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '').trim();

        let parsed;
        try { parsed = JSON.parse(raw); }
        catch (e) {
            if (isBasics) return res.status(200).json({ data: { nombre: '', rut: '', edad: '' } });
            return res.status(500).json({ error: 'Claude devolvió JSON inválido', raw });
        }
        if (isBasics) {
            return res.status(200).json({
                data: {
                    nombre: String(parsed.nombre || '').trim(),
                    // El RUT por regla determinista sobre el texto (más fiable); si
                    // no aparece con formato claro, se usa lo que devolvió la IA.
                    rut: extractRutFromText(text) || formatRut(String(parsed.rut || '')),
                    edad: String(parsed.edad || '').replace(/[^0-9]/g, '')
                }
            });
        }
        return res.status(200).json({ data: parsed });
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
}
