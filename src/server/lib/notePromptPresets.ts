/**
 * notePromptPresets — presets de tono y estructura de nota periodística
 * (F2.2).
 *
 * ÚNICA fuente de verdad de las directivas textuales que el pipeline
 * legacy (`newsService.generateNewsCopy`) inyecta al prompt según la
 * config del canal (`PipelineConfig.tone` / `PipelineConfig.structure`).
 * La extrae a un módulo SIN dependencias para que `noteFactoryService`
 * pueda absorberlas sin cargar `aiSdkService` (el módulo queda liviano y
 * los tests nunca tocan providers).
 *
 * `newsService` sigue re-exportando estos maps: los callers existentes
 * (`routes/pipeline.ts` lista los presets para el picker del pipeline)
 * no se tocan.
 */

export const TONE_PROMPTS: Record<string, string> = {
    formal:
        'Tono FORMAL: lenguaje institucional, preciso y sobrio. Oraciones estructuradas con sujeto-verbo-predicado claro. Evitar coloquialismos. Citar fuentes con nombre y cargo cuando esten disponibles.',
    informal:
        "Tono INFORMAL: lenguaje cercano y accesible sin perder rigurosidad periodistica. Permitir expresiones coloquiales argentinas ('se viene', 'pega fuerte'). Mantener datos duros pero explicarlos con naturalidad.",
    urgente:
        "Tono ULTIMO MOMENTO: maxima inmediatez. Oraciones cortas y punzantes. Arrancar con el hecho duro. Usar presente indicativo ('confirman', 'anuncian'). Transmitir la gravedad sin sensacionalismo.",
    analitico:
        "Tono ANALITICO: contextualizar cada hecho con antecedentes y consecuencias. Relacionar con tendencias mas amplias. Incluir perspectivas multiples. Usar lenguaje reflexivo ('esto implica que', 'en el marco de').",
};

export const STRUCTURE_PROMPTS: Record<string, string> = {
    flash:
        'FLASH INFORMATIVO: Exactamente 2-3 oraciones. Primera oracion = hecho + protagonista + lugar. Segunda = dato complementario o consecuencia inmediata. Sin introduccion ni cierre.',
    corta:
        'NOTA CORTA: Un parrafo de 4-5 oraciones. Abrir con el hecho principal respondiendo que-quien-donde. Desarrollar con un dato de contexto. Cerrar con impacto o proyeccion.',
    completa:
        'NOTA COMPLETA: 3-4 parrafos. P1: Lead informativo (que, quien, cuando, donde, por que). P2: Desarrollo con detalles, cifras y declaraciones. P3: Contexto y antecedentes relevantes. P4 (opcional): Reacciones o proyeccion futura.',
    cronica:
        'CRONICA: 4-5 parrafos narrativos. Abrir con la escena o momento mas impactante (in medias res). Desarrollar cronologicamente incorporando voces directas entre comillas. Incluir descripciones del ambiente. Cerrar con una reflexion que conecte con el lector.',
};

/** Keys válidas de `tone` — el service las valida con `in`. */
export const NOTE_TONE_KEYS = Object.keys(TONE_PROMPTS);

/** Keys válidas de `structure` — mismo dominio que NOTE_RUBROS. */
export const NOTE_STRUCTURE_KEYS = Object.keys(STRUCTURE_PROMPTS);
