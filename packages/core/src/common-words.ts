import { stripAccents } from './phonetics.js';
import { baseLanguage } from './language.js';

/**
 * Compact high-frequency English and Spanish vocabularies used for two safety
 * guards in local auto-learning:
 *
 * 1. Prevent common lowercase homophone swaps (e.g. "meat" -> "meet") from
 *    polluting the offline classifier.
 * 2. Detect when `observedSource` is an ordinary word (e.g. "perro" -> "PR",
 *    "audios" -> "Odysseus") so post-ASR deterministic rewriting is scoped to
 *    the originating app/language on first learn instead of clobbering prose.
 */

const COMMON_WORDS_EN = new Set([
  'about', 'above', 'across', 'act', 'action', 'actually', 'add', 'after', 'again', 'against', 'age', 'ago',
  'agree', 'air', 'all', 'allow', 'almost', 'alone', 'along', 'already', 'also', 'although', 'always', 'among',
  'amount', 'and', 'animal', 'another', 'answer', 'any', 'anyone', 'anything', 'appear', 'area', 'arm', 'around',
  'arrive', 'art', 'article', 'artist', 'ask', 'assume', 'attack', 'attention', 'audience', 'audio', 'audios',
  'author', 'available', 'avoid', 'away', 'baby', 'back', 'bad', 'bag', 'ball', 'bank', 'bar', 'base', 'be',
  'beat', 'beautiful', 'because', 'become', 'bed', 'before', 'begin', 'behavior', 'behind', 'believe', 'benefit',
  'best', 'better', 'between', 'beyond', 'big', 'bill', 'billion', 'bit', 'black', 'blood', 'blue', 'board',
  'body', 'book', 'born', 'both', 'box', 'boy', 'break', 'bring', 'brother', 'budget', 'build', 'building',
  'business', 'but', 'buy', 'call', 'camera', 'campaign', 'can', 'cancel', 'cancer', 'candidate', 'capital', 'car',
  'card', 'care', 'career', 'carry', 'case', 'cat', 'cats', 'catch', 'cause', 'cell', 'center', 'central',
  'century', 'certain', 'certainly', 'chair', 'challenge', 'chance', 'change', 'character', 'charge', 'check',
  'child', 'choice', 'choose', 'church', 'citizen', 'city', 'civil', 'claim', 'class', 'clear', 'clearly',
  'close', 'coach', 'cold', 'collection', 'college', 'color', 'come', 'commercial', 'common', 'community',
  'company', 'compare', 'computer', 'concern', 'condition', 'conference', 'consider', 'consumer', 'contain',
  'continue', 'control', 'cost', 'could', 'country', 'couple', 'course', 'court', 'cover', 'create', 'crime',
  'cultural', 'culture', 'cup', 'current', 'customer', 'cut', 'dark', 'data', 'daughter', 'day', 'days', 'dead',
  'deal', 'death', 'debate', 'decade', 'decide', 'decision', 'deep', 'defense', 'degree', 'democratic',
  'describe', 'design', 'despite', 'detail', 'determine', 'develop', 'development', 'die', 'difference',
  'different', 'difficult', 'dinner', 'direction', 'director', 'discover', 'discuss', 'discussion', 'disease',
  'doctor', 'dog', 'dogs', 'door', 'down', 'draw', 'dream', 'drive', 'drop', 'drug', 'during', 'each', 'early',
  'east', 'easy', 'eat', 'economic', 'economy', 'edge', 'education', 'effect', 'effort', 'eight', 'either',
  'election', 'else', 'employee', 'end', 'energy', 'enjoy', 'enough', 'enter', 'entire', 'environment',
  'environmental', 'especially', 'establish', 'even', 'evening', 'event', 'ever', 'every', 'everybody',
  'everyone', 'everything', 'evidence', 'exactly', 'example', 'executive', 'exist', 'expect', 'experience',
  'expert', 'explain', 'eye', 'face', 'fact', 'factor', 'fail', 'fall', 'family', 'far', 'fast', 'father',
  'fear', 'federal', 'feel', 'feeling', 'few', 'field', 'fight', 'figure', 'fill', 'film', 'final', 'finally',
  'financial', 'find', 'fine', 'finger', 'finish', 'fire', 'firm', 'first', 'fish', 'five', 'floor', 'fly',
  'focus', 'follow', 'food', 'foot', 'for', 'force', 'foreign', 'forget', 'form', 'former', 'forward', 'four',
  'free', 'friend', 'from', 'front', 'full', 'fund', 'future', 'game', 'garden', 'gas', 'general', 'generation',
  'get', 'girl', 'give', 'glass', 'go', 'goal', 'good', 'government', 'great', 'green', 'ground', 'group',
  'grow', 'growth', 'guess', 'gun', 'guy', 'hair', 'half', 'hand', 'hang', 'happen', 'happy', 'hard', 'have',
  'head', 'health', 'hear', 'heart', 'heat', 'heavy', 'help', 'her', 'here', 'herself', 'high', 'him', 'himself',
  'his', 'history', 'hit', 'hold', 'home', 'hope', 'hospital', 'hot', 'hotel', 'hour', 'house', 'how', 'however',
  'huge', 'human', 'hundred', 'husband', 'idea', 'identify', 'image', 'imagine', 'impact', 'important', 'improve',
  'include', 'including', 'increase', 'indeed', 'indicate', 'individual', 'industry', 'information', 'inside',
  'instead', 'institution', 'interest', 'interesting', 'international', 'interview', 'into', 'investment',
  'involve', 'issue', 'item', 'its', 'itself', 'job', 'join', 'just', 'keep', 'key', 'kid', 'kill', 'kind',
  'kitchen', 'know', 'knowledge', 'land', 'language', 'large', 'last', 'late', 'later', 'laugh', 'law', 'lawyer',
  'lay', 'lead', 'leader', 'learn', 'least', 'leave', 'left', 'leg', 'legal', 'less', 'let', 'letter', 'level',
  'lie', 'life', 'light', 'like', 'likely', 'line', 'list', 'listen', 'little', 'live', 'local', 'long', 'look',
  'lose', 'loss', 'lot', 'love', 'low', 'machine', 'magazine', 'mail', 'main', 'maintain', 'major', 'majority',
  'make', 'male', 'man', 'manage', 'management', 'manager', 'many', 'market', 'marriage', 'material', 'matter',
  'may', 'maybe', 'mean', 'measure', 'meat', 'media', 'medical', 'meet', 'meeting', 'member', 'memory', 'mention',
  'message', 'method', 'middle', 'might', 'military', 'million', 'mind', 'minute', 'miss', 'mission', 'model',
  'modern', 'moment', 'money', 'month', 'more', 'morning', 'most', 'mother', 'mouth', 'move', 'movement', 'movie',
  'much', 'music', 'must', 'myself', 'name', 'nation', 'national', 'natural', 'nature', 'near', 'nearly',
  'necessary', 'need', 'network', 'never', 'new', 'news', 'newspaper', 'next', 'nice', 'night', 'nine', 'none',
  'nor', 'north', 'not', 'note', 'nothing', 'notice', 'now', 'number', 'occur', 'off', 'offer', 'office',
  'officer', 'official', 'often', 'oil', 'old', 'once', 'one', 'only', 'onto', 'open', 'operation', 'opportunity',
  'option', 'order', 'organization', 'other', 'others', 'our', 'out', 'outside', 'over', 'own', 'owner', 'page',
  'pain', 'painting', 'paper', 'parent', 'part', 'participant', 'particular', 'particularly', 'partner', 'party',
  'pass', 'past', 'patient', 'pattern', 'pay', 'peace', 'people', 'per', 'perform', 'performance', 'perhaps',
  'period', 'person', 'personal', 'phone', 'physical', 'pick', 'picture', 'piece', 'place', 'plan', 'plant',
  'play', 'player', 'point', 'police', 'policy', 'political', 'politics', 'poor', 'popular', 'population',
  'position', 'positive', 'possible', 'power', 'practice', 'prepare', 'present', 'president', 'pressure',
  'pretty', 'prevent', 'price', 'private', 'probably', 'problem', 'process', 'produce', 'product', 'production',
  'professional', 'professor', 'program', 'project', 'property', 'protect', 'prove', 'provide', 'public', 'pull',
  'purpose', 'push', 'put', 'quality', 'question', 'quickly', 'quite', 'race', 'radio', 'raise', 'range', 'rate',
  'rather', 'reach', 'read', 'ready', 'real', 'reality', 'realize', 'really', 'reason', 'receive', 'recent',
  'recently', 'recognize', 'record', 'red', 'reduce', 'reflect', 'region', 'relate', 'relationship', 'religious',
  'remain', 'remember', 'remove', 'report', 'represent', 'republican', 'require', 'research', 'resource',
  'respond', 'response', 'responsibility', 'rest', 'result', 'return', 'reveal', 'rich', 'right', 'rise', 'risk',
  'road', 'rock', 'role', 'room', 'rule', 'run', 'safe', 'same', 'save', 'say', 'scene', 'school', 'science',
  'scientist', 'score', 'sea', 'season', 'seat', 'second', 'section', 'security', 'see', 'seek', 'seem', 'sell',
  'send', 'senior', 'sense', 'series', 'serious', 'serve', 'service', 'set', 'seven', 'several', 'sex', 'sexual',
  'shake', 'share', 'she', 'shoot', 'short', 'shot', 'should', 'shoulder', 'show', 'side', 'sign', 'significant',
  'similar', 'simple', 'simply', 'since', 'sing', 'single', 'sister', 'sit', 'site', 'situation', 'six', 'size',
  'skill', 'skin', 'small', 'smile', 'social', 'society', 'soldier', 'some', 'somebody', 'someone', 'something',
  'sometimes', 'son', 'song', 'soon', 'sort', 'sound', 'source', 'south', 'southern', 'space', 'speak',
  'special', 'specific', 'speech', 'spend', 'sport', 'spring', 'staff', 'stage', 'stand', 'standard', 'star',
  'start', 'state', 'statement', 'station', 'stay', 'step', 'still', 'stock', 'stop', 'store', 'story',
  'strategy', 'street', 'strong', 'structure', 'student', 'study', 'stuff', 'style', 'subject', 'success',
  'successful', 'such', 'suddenly', 'suffer', 'suggest', 'summer', 'support', 'sure', 'surface', 'system',
  'table', 'take', 'talk', 'task', 'tax', 'teach', 'teacher', 'team', 'technology', 'television', 'tell', 'ten',
  'tend', 'term', 'test', 'than', 'thank', 'that', 'their', 'them', 'themselves', 'then', 'theory', 'there',
  'these', 'they', 'thing', 'think', 'third', 'this', 'those', 'though', 'thought', 'thousand', 'threat', 'three',
  'through', 'throughout', 'throw', 'thus', 'time', 'today', 'together', 'tomorrow', 'tonight', 'too', 'top',
  'total', 'tough', 'toward', 'town', 'trade', 'traditional', 'training', 'travel', 'treat', 'treatment', 'tree',
  'trial', 'trip', 'trouble', 'true', 'truth', 'try', 'turn', 'two', 'type', 'under', 'understand', 'unit',
  'until', 'upon', 'use', 'usually', 'value', 'various', 'very', 'victim', 'view', 'violence', 'visit', 'voice',
  'vote', 'wait', 'walk', 'wall', 'want', 'war', 'watch', 'water', 'way', 'weapon', 'wear', 'week', 'weight',
  'well', 'west', 'western', 'what', 'whatever', 'when', 'where', 'whether', 'which', 'while', 'white', 'who',
  'whole', 'whom', 'whose', 'why', 'wide', 'wife', 'will', 'win', 'wind', 'window', 'wish', 'with', 'within',
  'without', 'woman', 'wonder', 'word', 'work', 'worker', 'world', 'worry', 'would', 'write', 'writer', 'wrong',
  'yard', 'yeah', 'year', 'yes', 'yesterday', 'yet', 'you', 'young', 'your', 'yourself',
]);

const COMMON_WORDS_ES = new Set([
  'abajo', 'abrir', 'acerca', 'actuar', 'acuerdo', 'adelante', 'ademas', 'adentro', 'agua', 'ahora', 'aire', 'al',
  'algo', 'alguien', 'algun', 'alguna', 'algunas', 'alguno', 'algunos', 'alla', 'alli', 'alto', 'amigo', 'amor',
  'andar', 'animal', 'anio', 'ano', 'anos', 'ante', 'anterior', 'antes', 'aqui', 'area', 'arriba', 'arte', 'asi',
  'asunto', 'atras', 'audio', 'audios', 'aun', 'aunque', 'autor', 'ayer', 'ayuda', 'ayudar', 'azul', 'bajar',
  'bajo', 'banco', 'barco', 'base', 'bastante', 'beber', 'bien', 'blanco', 'boca', 'brazo', 'buen', 'buena',
  'buenas', 'bueno', 'buenos', 'buscar', 'caballo', 'cabeza', 'cada', 'caer', 'cafe', 'calle', 'calor', 'cama',
  'cambiar', 'cambio', 'camino', 'campo', 'cancion', 'cantar', 'cantidad', 'capacidad', 'capital', 'cara',
  'carne', 'carta', 'casa', 'casas', 'casi', 'caso', 'casos', 'causa', 'cerca', 'cerrar', 'chica', 'chico',
  'cielo', 'cien', 'ciento', 'cierto', 'cinco', 'ciudad', 'claro', 'clase', 'color', 'comenzar', 'comer',
  'como', 'compania', 'comprar', 'comprender', 'comun', 'con', 'conocer', 'conseguir', 'considerar', 'contar',
  'contento', 'continuar', 'contra', 'control', 'corazon', 'correr', 'cortar', 'cosa', 'cosas', 'costa',
  'crear', 'crecer', 'creer', 'cual', 'cuales', 'cualquier', 'cuando', 'cuanto', 'cuarto', 'cuatro', 'cuenta',
  'cuerpo', 'cuestion', 'cultura', 'cumplir', 'curso', 'dar', 'dato', 'datos', 'de', 'deber', 'decir', 'decidir',
  'decision', 'dejar', 'del', 'delante', 'demas', 'demasiado', 'dentro', 'derecho', 'desarrollar', 'desarrollo',
  'desde', 'desear', 'deseo', 'despues', 'detras', 'dia', 'dias', 'dice', 'dicho', 'diez', 'diferencia',
  'diferente', 'dificil', 'dinero', 'dios', 'direccion', 'director', 'dirigir', 'discurso', 'distancia',
  'distinto', 'diverso', 'doctor', 'dolor', 'donde', 'dos', 'duda', 'durante', 'duro', 'echar', 'edad', 'efecto',
  'ejemplo', 'el', 'ella', 'ellas', 'ello', 'ellos', 'embargo', 'empezar', 'empresa', 'empresas', 'en',
  'encima', 'encontrar', 'energia', 'enero', 'enfermedad', 'entender', 'entero', 'entonces', 'entrar', 'entre',
  'enviar', 'epoca', 'equipo', 'era', 'eran', 'eres', 'error', 'es', 'esa', 'esas', 'ese', 'eso', 'esos',
  'espacio', 'espana', 'espanol', 'especial', 'especie', 'esperar', 'espiritu', 'esta', 'establecer', 'estado',
  'estan', 'estar', 'estas', 'este', 'esto', 'estos', 'estructura', 'estudiar', 'estudio', 'etapa', 'europa',
  'evitar', 'exacto', 'examen', 'existir', 'exito', 'experiencia', 'explicar', 'expresion', 'exterior',
  'falta', 'faltar', 'familia', 'favor', 'fecha', 'feliz', 'fuego', 'fuera', 'fuerte', 'fuerza', 'fin', 'final',
  'flor', 'fondo', 'forma', 'formar', 'francia', 'frase', 'frecuencia', 'frente', 'frio', 'fruta', 'fue', 'fuente',
  'fueron', 'funcion', 'funcionar', 'futuro', 'ganar', 'gato', 'gatos', 'general', 'gente', 'gobierno', 'golpe',
  'gracias', 'gran', 'grande', 'grandes', 'grupo', 'grupos', 'guardar', 'guerra', 'gustar', 'gusto', 'haber',
  'habia', 'hablar', 'hace', 'hacer', 'hacia', 'haciendo', 'hallar', 'han', 'hasta', 'hay', 'haya', 'hecho',
  'hermana', 'hermano', 'hermoso', 'hija', 'hijo', 'hijos', 'historia', 'hombre', 'hombres', 'hora', 'horas',
  'hoy', 'hubo', 'humano', 'idea', 'ideas', 'idioma', 'iglesia', 'igual', 'imagen', 'imaginar', 'importancia',
  'importante', 'importar', 'imposible', 'incluir', 'incluso', 'indicar', 'industria', 'informacion',
  'informe', 'ingles', 'iniciar', 'inicio', 'inmediato', 'intentar', 'interes', 'interesante', 'interior',
  'internacional', 'ir', 'izquierda', 'jamas', 'jefe', 'joven', 'jovenes', 'juego', 'jugar', 'juicio', 'junto',
  'justo', 'la', 'lado', 'largo', 'las', 'le', 'leer', 'lejos', 'lengua', 'lenguaje', 'lento', 'les', 'letra',
  'levantar', 'ley', 'leyes', 'libertad', 'libre', 'libro', 'libros', 'linea', 'lista', 'listo', 'llamar',
  'llegar', 'llenar', 'lleno', 'llevar', 'llorar', 'lo', 'loco', 'lograr', 'los', 'lucha', 'luego', 'lugar',
  'lugares', 'luna', 'luz', 'madre', 'maestro', 'mal', 'malo', 'mama', 'mandar', 'manera', 'mano', 'manos',
  'mantener', 'manana', 'mar', 'marcar', 'marco', 'marido', 'mas', 'masa', 'matar', 'materia', 'material',
  'mayor', 'mayoria', 'me', 'media', 'medida', 'medio', 'medios', 'mejor', 'mejorar', 'memoria', 'menor',
  'menos', 'mensaje', 'mente', 'menudo', 'mercado', 'merecer', 'mes', 'mesa', 'meses', 'meter', 'metodo',
  'metro', 'mi', 'miedo', 'miembro', 'mientras', 'mil', 'millon', 'millones', 'minuto', 'minutos', 'mio',
  'mirada', 'mirar', 'mis', 'misma', 'mismo', 'mismos', 'mitad', 'modelo', 'modo', 'momento', 'momentos',
  'moneda', 'montana', 'moral', 'morir', 'mostrar', 'motivo', 'mover', 'movimiento', 'muchacha', 'muchacho',
  'mucho', 'muchos', 'muerte', 'muerto', 'mujer', 'mujeres', 'mundo', 'musica', 'muy', 'nacer', 'nacional',
  'nada', 'nadie', 'natural', 'naturaleza', 'necesario', 'necesidad', 'necesitar', 'negar', 'negocio', 'negro',
  'ni', 'ningun', 'ninguna', 'ninguno', 'nina', 'nino', 'ninos', 'nivel', 'no', 'noche', 'nombre', 'normal',
  'norte', 'nos', 'nosotros', 'nota', 'notar', 'noticia', 'novela', 'nuestro', 'nuestra', 'nueva', 'nuevas',
  'nueve', 'nuevo', 'nuevos', 'numero', 'nunca', 'objeto', 'obligar', 'obra', 'obras', 'observar', 'obtener',
  'ocasion', 'ocho', 'ocupar', 'ocurrir', 'oeste', 'ofrecer', 'oido', 'oir', 'ojala', 'ojo', 'ojos', 'olvidar',
  'opinion', 'orden', 'ordenar', 'organizacion', 'origen', 'oro', 'os', 'oscuro', 'otra', 'otras', 'otro',
  'otros', 'paciente', 'padre', 'padres', 'pagar', 'pagina', 'pais', 'paises', 'palabra', 'palabras', 'pan',
  'papa', 'papel', 'par', 'para', 'parar', 'parecer', 'pared', 'pareja', 'parte', 'partes', 'participar',
  'particular', 'partido', 'partir', 'pasado', 'pasar', 'paso', 'paz', 'pecho', 'pedir', 'pelicula', 'peligro',
  'pelo', 'pena', 'pensamiento', 'pensar', 'peor', 'pequena', 'pequeno', 'perder', 'perfecto', 'periodico',
  'periodo', 'permitir', 'pero', 'perro', 'perros', 'persona', 'personas', 'personal', 'pesar', 'peso', 'pie',
  'piedra', 'piel', 'pierna', 'pies', 'pintura', 'piso', 'placer', 'plan', 'planta', 'plata', 'plaza', 'pleno',
  'poblacion', 'pobre', 'poco', 'pocos', 'poder', 'poema', 'policia', 'politica', 'politico', 'poner',
  'popular', 'por', 'porque', 'poseer', 'posibilidad', 'posible', 'posicion', 'precio', 'preciso', 'preferir',
  'pregunta', 'preguntar', 'prensa', 'preocupar', 'preparar', 'presencia', 'presentar', 'presente',
  'presidente', 'presion', 'prever', 'primer', 'primera', 'primero', 'principal', 'principio', 'privado',
  'probable', 'problema', 'problemas', 'proceso', 'producir', 'producto', 'productos', 'profesion', 'profesor',
  'profundo', 'programa', 'pronto', 'propia', 'propio', 'proponer', 'propuesta', 'proteger', 'proximo',
  'proyecto', 'prueba', 'publico', 'pueblo', 'puede', 'pueden', 'puedo', 'puerta', 'puerto', 'pues', 'puesto',
  'pulida', 'pulido', 'punto', 'puntos', 'puro', 'que', 'quedar', 'querer', 'quien', 'quienes', 'quiero', 'quitar',
  'quizas', 'radio', 'rapido', 'raro', 'rato', 'razon', 'razones', 'real', 'realidad', 'realizar', 'recibir',
  'reciente', 'recoger', 'reconocer', 'recordar', 'recorrer', 'recurso', 'red', 'reducir', 'referir', 'regimen',
  'region', 'regresar', 'relacion', 'relaciones', 'reloj', 'remedio', 'repetir', 'representar', 'resolver',
  'respecto', 'respirar', 'responder', 'respuesta', 'resto', 'resultado', 'resultar', 'reunion', 'reunir',
  'revista', 'rey', 'rico', 'riesgo', 'rio', 'rodear', 'rojo', 'romper', 'ropa', 'rostro', 'ruido', 'saber',
  'sacar', 'sala', 'salida', 'salir', 'salud', 'sangre', 'santo', 'se', 'sea', 'secar', 'secretario', 'sector',
  'seguir', 'segun', 'segundo', 'seguridad', 'seguro', 'seis', 'semana', 'semejante', 'senalar', 'senor',
  'senora', 'sensacion', 'sentar', 'sentido', 'sentimiento', 'sentir', 'separar', 'ser', 'sera', 'seria', 'serie',
  'serio', 'servicio', 'servir', 'si', 'sido', 'siempre', 'siendo', 'siete', 'siglo', 'significar', 'siguiente',
  'silencio', 'simple', 'sin', 'sino', 'sistema', 'sistemas', 'sitio', 'situacion', 'sobre', 'social',
  'sociedad', 'sol', 'sola', 'solamente', 'solo', 'solucion', 'sombra', 'somos', 'son', 'sonar', 'sonido',
  'sonreir', 'sorprender', 'sostener', 'soy', 'su', 'subir', 'suceder', 'suelo', 'sueno', 'suerte',
  'suficiente', 'sufrir', 'sujeto', 'suma', 'superior', 'suponer', 'sur', 'surgir', 'sus', 'sustancia', 'tal',
  'tales', 'tambien', 'tampoco', 'tan', 'tanto', 'tarde', 'tarea', 'te', 'teatro', 'tecnica', 'tecnico',
  'telefono', 'tema', 'temas', 'temer', 'temprano', 'tender', 'tener', 'tenia', 'teoria', 'tercer', 'terminar',
  'termino', 'texto', 'tiempo', 'tiempos', 'tiene', 'tienen', 'tierra', 'tipo', 'tipos', 'tirar', 'titulo',
  'tocar', 'toda', 'todas', 'todavia', 'todo', 'todos', 'tomar', 'tono', 'total', 'trabajar', 'trabajo', 'traer',
  'tras', 'tratar', 'tres', 'triste', 'tu', 'tus', 'tuvo', 'ultima', 'ultimo', 'un', 'una', 'unas', 'unico',
  'unidad', 'unir', 'uno', 'unos', 'usar', 'uso', 'usted', 'ustedes', 'util', 'utilizar', 'va', 'vacio', 'valer',
  'valor', 'vamos', 'van', 'varias', 'varios', 'veces', 'vecino', 'veinte', 'velocidad', 'vender', 'venir',
  'venta', 'ventana', 'ver', 'verano', 'verdad', 'verdadero', 'verde', 'vestido', 'vez', 'via', 'viajar',
  'viaje', 'vida', 'viejo', 'viento', 'viernes', 'vista', 'visto', 'vivir', 'vivo', 'voces', 'voluntad',
  'volver', 'vosotros', 'voz', 'vuelta', 'y', 'ya', 'yo', 'zona',
]);

function normalizeTokens(phrase: string): string[] {
  return stripAccents(phrase)
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** True when every token of `phrase` is a common everyday EN or ES word. */
export function isCommonWord(phrase: string): boolean {
  const tokens = normalizeTokens(phrase);
  if (tokens.length === 0) return false;
  return tokens.every((t) => COMMON_WORDS_EN.has(t) || COMMON_WORDS_ES.has(t));
}

export interface CommonLanguageMatch {
  en: boolean;
  es: boolean;
}

/** Reports whether all tokens of `observedSource` exist in common EN / ES vocabularies. */
export function commonWordLanguages(observedSource: string): CommonLanguageMatch {
  const tokens = normalizeTokens(observedSource);
  if (tokens.length === 0) return { en: false, es: false };
  return {
    en: tokens.every((t) => COMMON_WORDS_EN.has(t)),
    es: tokens.every((t) => COMMON_WORDS_ES.has(t)),
  };
}

export type CollisionClassification = 'none' | 'other-language' | 'same-language';

/**
 * Classify whether `observedSource` collides with an ordinary word in the
 * active dictation language or the secondary language (EN/ES).
 */
export function classifyObservedCollision(
  observedSource: string,
  language?: string,
): CollisionClassification {
  const { en, es } = commonWordLanguages(observedSource);
  if (!en && !es) return 'none';

  const base = baseLanguage(language ?? '');
  if (base === 'en') {
    if (en) return 'same-language';
    if (es) return 'other-language';
  } else if (base === 'es') {
    if (es) return 'same-language';
    if (en) return 'other-language';
  }
  return 'same-language';
}
