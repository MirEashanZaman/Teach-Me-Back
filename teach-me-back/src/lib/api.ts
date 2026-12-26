import type { EvaluationRequest, EvaluationResponse } from "../types/evaluation";

export type { EvaluationRequest, EvaluationResponse };

export interface FollowUpRequest {
  topic: string;
  explanation: string;
  student_question: string;
  answer: string;
}

export interface FollowUpResponse {
  updated_score: number;
  resolved: boolean;
  feedback: string;
  next_question: string;
}

export interface ApiErrorResponse {
  error: string;
}

export class ApiRequestError extends Error {
  readonly isOffline: boolean;
  readonly status?: number;

  constructor(message: string, options: { isOffline: boolean; status?: number }) {
    super(message);
    this.name = "ApiRequestError";
    this.isOffline = options.isOffline;
    this.status = options.status;
  }
}

interface ConceptDefinition {
  label: string;
  terms: string[];
}

interface ContradictionRule {
  pattern: RegExp;
  note: string;
}

interface TopicFallbackProfile {
  name: string;
  concepts: ConceptDefinition[];
  contradictions: ContradictionRule[];
  followUpQuestion: string;
}

const API_BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? "").trim().replace(/\/+$/, "");

export function hasConfiguredApi(): boolean {
  return API_BASE_URL.length > 0;
}

const KNOWN_SHORT_TERMS = new Set([
  "api", "bfs", "cdn", "cpu", "dfs", "dom", "get", "jwt", "key", "lfu", "log", "lru", "map",
  "mid", "put", "ram", "row", "sql", "ttl", "uri", "url", "use", "way",
]);

const EXPLANATION_WORDS = new Set([
  "after", "allows", "are", "avoids", "because", "before", "blocks", "breaks", "by", "calling",
  "calls", "can", "changes", "checks", "combines", "compares", "converts", "creates", "cuts",
  "divides", "does", "each", "eliminates", "ensures", "every", "fetches", "finds", "follows",
  "from", "gives", "goes", "grows", "halves", "has", "have", "helps", "hits", "if", "ignores",
  "instead", "into", "is", "keeps", "looks", "makes", "maps", "matches", "means", "merges",
  "narrows", "prevents", "reads", "reduces", "repeats", "returns", "runs", "saves", "scales",
  "searches", "sends", "shrinks", "since", "skips", "solves", "speeds", "splits", "starts",
  "stops", "stores", "submits", "takes", "than", "that", "then", "therefore", "through", "to",
  "turns", "until", "uses", "using", "was", "when", "where", "which", "while", "will", "with",
  "without", "works",
]);

const REASONING_PHRASES = [
  "because",
  "for example",
  "which means",
  "so that",
  "until",
  "instead of",
  "therefore",
  "each step",
  "as a result",
  "when",
  "while",
  "since",
];

const TOPIC_PROFILES: TopicFallbackProfile[] = [
  {
    name: "Binary Search",
    concepts: [
      {
        label: "sorted input",
        terms: ["sorted", "ordered", "in order", "ascending", "descending", "monotonic"],
      },
      {
        label: "middle element",
        terms: ["middle", "midpoint", "mid", "center", "halfway"],
      },
      {
        label: "halving the search space",
        terms: ["half", "halve", "halves", "halving", "cut in half", "divide", "split", "eliminat", "discard", "narrow", "ignore one side", "throw away"],
      },
      {
        label: "logarithmic efficiency",
        terms: ["log", "logarithmic", "o(log", "few steps", "faster than linear"],
      },
    ],
    contradictions: [
      {
        pattern: /works?\s+on\s+(any\s+)?unsorted|doesn['’]?t\s+need\s+(to\s+be\s+)?sorted|checks?\s+every\s+(single\s+)?element\s+one\s+by\s+one/i,
        note: "Binary Search requires sorted input and skips half the remaining range instead of checking every element sequentially.",
      },
    ],
    followUpQuestion: "Can you walk through an example of Binary Search on a sorted array and explain what happens when the target is not present?",
  },
  {
    name: "Recursion",
    concepts: [
      {
        label: "self-calling function",
        terms: ["calls itself", "calling itself", "call itself", "calls on itself", "self-call", "invokes itself", "repeats itself", "recursive"],
      },
      {
        label: "base case (stopping condition)",
        terms: ["base case", "stopping condition", "stop condition", "exit condition", "stops when", "stops calling", "terminat", "end condition", "simplest case"],
      },
      {
        label: "smaller subproblem",
        terms: ["smaller", "subproblem", "breaks down", "break down", "shrink", "reduces", "simpler version", "closer to"],
      },
      {
        label: "call stack",
        terms: ["call stack", "stack", "frame", "unwinds", "returns back", "memory"],
      },
    ],
    contradictions: [
      {
        pattern: /no\s+base\s+case\s+(is\s+)?needed|doesn['’]?t\s+need\s+a?\s*(base|stop)|never\s+stops\s+by\s+design/i,
        note: "A valid recursive function needs a reachable base case (stopping condition) so it does not overflow the call stack.",
      },
    ],
    followUpQuestion: "What happens in a recursive function if the base case is missing or never reached, and how does the call stack behave?",
  },
  {
    name: "Hash Tables",
    concepts: [
      {
        label: "key-value mapping",
        terms: ["key-value", "key value", "keys to values", "key to a value", "maps keys", "map keys", "pair", "dictionary", "lookup"],
      },
      {
        label: "hash function and buckets",
        terms: ["hash function", "hashing", "hashes", "bucket", "slot", "array index", "turns a key", "converts a key"],
      },
      {
        label: "collision handling",
        terms: ["collision", "same bucket", "same index", "two keys", "chaining", "open addressing", "probing", "linked list"],
      },
      {
        label: "average O(1) lookup",
        terms: ["o(1)", "constant time", "instant", "average time", "direct lookup", "fast lookup"],
      },
    ],
    contradictions: [
      {
        pattern: /collisions?\s+(are\s+)?impossible|never\s+collide|keeps?\s+keys?\s+in\s+sorted\s+order/i,
        note: "Hash tables do not keep keys sorted, and collisions can happen when two keys map to the same bucket.",
      },
    ],
    followUpQuestion: "How does a hash table handle collisions when two different keys hash to the same bucket, and how can that affect lookup time?",
  },
  {
    name: "Big-O Notation",
    concepts: [
      {
        label: "growth rate with input size",
        terms: ["growth", "grows", "scale", "scales", "scaling", "input size", "as n grows", "larger input", "more data"],
      },
      {
        label: "worst-case upper bound",
        terms: ["worst case", "worst-case", "upper bound", "at most", "maximum", "asymptotic"],
      },
      {
        label: "dropping constants",
        terms: ["drop constant", "drops constant", "ignore constant", "ignores constant", "dominant term", "lower-order", "lower order", "biggest term"],
      },
      {
        label: "time or space complexity",
        terms: ["time complexity", "space complexity", "runtime", "memory", "o(1)", "o(n)", "o(log", "o(n^2", "linear", "quadratic", "logarithmic"],
      },
    ],
    contradictions: [
      {
        pattern: /exact\s+(number\s+of\s+)?(seconds|milliseconds)|measures?\s+cpu\s+clock\s+speed/i,
        note: "Big-O describes how time or space grows with input size rather than exact wall-clock seconds on a specific CPU.",
      },
    ],
    followUpQuestion: "Why does Big-O notation drop constant factors and lower-order terms when comparing two algorithms as input size grows?",
  },
  {
    name: "Breadth-First Search (BFS)",
    concepts: [
      {
        label: "level-by-level exploration",
        terms: ["level by level", "level-by-level", "layer by layer", "all neighbors", "closest first", "breadth", "wave"],
      },
      {
        label: "FIFO queue",
        terms: ["queue", "fifo", "first in first out", "first-in", "enqueue", "dequeue"],
      },
      {
        label: "visited tracking",
        terms: ["visited", "seen", "mark", "avoid cycles", "revisit", "already checked"],
      },
      {
        label: "shortest path in unweighted graphs",
        terms: ["shortest path", "fewest edges", "minimum steps", "unweighted", "nearest"],
      },
    ],
    contradictions: [
      {
        pattern: /goes?\s+as\s+deep\s+as\s+possible\s+first|uses?\s+a\s+lifo\s+stack\s+instead\s+of\s+a\s+queue/i,
        note: "BFS explores neighbors level by level using a FIFO queue rather than plunging deep with a stack.",
      },
    ],
    followUpQuestion: "Why does BFS guarantee the shortest path in an unweighted graph, and what role does the queue play?",
  },
  {
    name: "Depth-First Search (DFS)",
    concepts: [
      {
        label: "deep branch exploration",
        terms: ["as deep as possible", "deep first", "one branch", "follow a path", "down a path", "depth"],
      },
      {
        label: "stack or recursion",
        terms: ["stack", "recursion", "recursive", "lifo", "call stack"],
      },
      {
        label: "backtracking",
        terms: ["backtrack", "backtracks", "backtracking", "dead end", "go back", "step back", "returns to"],
      },
      {
        label: "visited tracking",
        terms: ["visited", "seen", "mark", "avoid cycles", "infinite loop", "already checked"],
      },
    ],
    contradictions: [
      {
        pattern: /always\s+finds?\s+the\s+shortest\s+path|explores?\s+level\s+by\s+level\s+with\s+a\s+queue/i,
        note: "DFS explores deeply before backtracking and does not guarantee the shortest path in unweighted graphs.",
      },
    ],
    followUpQuestion: "When would you choose DFS over BFS, and how do you prevent infinite loops in graphs with cycles?",
  },
  {
    name: "Sorting Algorithms",
    concepts: [
      {
        label: "ordering elements",
        terms: ["in order", "ascending", "descending", "smallest to largest", "rearrange", "arrange", "ordered"],
      },
      {
        label: "comparison or partitioning",
        terms: ["compare", "swap", "merge", "pivot", "partition", "divide and conquer", "split"],
      },
      {
        label: "complexity trade-offs",
        terms: ["o(n log", "n log n", "o(n^2", "quadratic", "quicksort", "mergesort", "merge sort", "quick sort", "bubble sort", "time complexity"],
      },
      {
        label: "memory or stability trade-offs",
        terms: ["in-place", "in place", "extra memory", "space", "stable", "stability", "relative order"],
      },
    ],
    contradictions: [
      {
        pattern: /always\s+runs?\s+in\s+o\(1\)|comparison\s+sort[^.!?\n]{0,30}faster\s+than\s+o\(n\s*log/i,
        note: "General comparison-based sorting algorithms have a lower bound of O(n log n) comparisons.",
      },
    ],
    followUpQuestion: "How do Merge Sort and Quick Sort differ in worst-case time complexity, space usage, and stability?",
  },
  {
    name: "Stack vs Queue",
    concepts: [
      {
        label: "stack is LIFO",
        terms: ["lifo", "last in first out", "last-in", "top of the stack", "most recent", "pile of plates"],
      },
      {
        label: "queue is FIFO",
        terms: ["fifo", "first in first out", "first-in", "front of the queue", "waiting line", "line of people"],
      },
      {
        label: "push/pop vs enqueue/dequeue",
        terms: ["push", "pop", "enqueue", "dequeue", "add to the top", "remove from the front"],
      },
      {
        label: "practical use cases",
        terms: ["undo", "call stack", "browser history", "task queue", "print queue", "scheduling", "bfs", "dfs"],
      },
    ],
    contradictions: [
      {
        pattern: /stack\s+is\s+(fifo|first\s+in\s+first\s+out)|queue\s+is\s+(lifo|last\s+in\s+first\s+out)/i,
        note: "A stack is LIFO (last-in, first-out), while a queue is FIFO (first-in, first-out).",
      },
    ],
    followUpQuestion: "Can you give one real-world software use case for a stack and one for a queue, explaining why LIFO or FIFO fits each?",
  },
  {
    name: "HTTP GET vs POST",
    concepts: [
      {
        label: "safe and idempotent reads",
        terms: ["get retrieves", "get fetches", "get reads", "get requests", "fetch data", "read data", "retrieve", "get is for reading", "idempotent", "safe", "no side effect", "doesn't change", "does not change"],
      },
      {
        label: "creating or updating server state",
        terms: ["post sends", "post creates", "post submits", "create data", "submit", "create resources", "update server", "send data", "post is for creating"],
      },
      {
        label: "request body vs query params",
        terms: ["query", "url", "request body", "in the body", "payload", "parameters", "params"],
      },
      {
        label: "caching behavior",
        terms: ["cacheable", "cached", "caching", "cache", "bookmark"],
      },
    ],
    contradictions: [
      {
        pattern: /\bget\b[^.!?\n]{0,60}\b(deletes?|drops?|wipes?|destroys?|modif(?:y|ies)|mutates?|changes?)\b[^.!?\n]{0,40}\b(database|databases|server|data|state|records?)\b/i,
        note: "HTTP GET is intended to be a safe, idempotent read request and should not delete or modify server state.",
      },
      {
        pattern: /\bpost\b[^.!?\n]{0,60}\b(only\s+reads?|only\s+fetches?|only\s+retrieves?|read[- ]only|never\s+modifies?|cached\s+html)\b/i,
        note: "HTTP POST is used to send data in the request body to create or update server state, not just to read cached HTML.",
      },
    ],
    followUpQuestion: "Why is HTTP GET considered safe and idempotent while POST is generally not, and when would you choose one over the other?",
  },
  {
    name: "REST API Principles",
    concepts: [
      {
        label: "resource-based URLs",
        terms: ["resource", "uri", "url", "endpoint", "nouns", "collection"],
      },
      {
        label: "standard HTTP methods",
        terms: ["get", "post", "put", "patch", "delete", "http method", "verbs"],
      },
      {
        label: "statelessness",
        terms: ["stateless", "no session", "every request contains", "independent", "self-contained"],
      },
      {
        label: "status codes and representations",
        terms: ["status code", "200", "201", "404", "json", "representation", "response"],
      },
    ],
    contradictions: [
      {
        pattern: /rest\s+(requires?|must\s+use)\s+server[- ]side\s+sessions|stateful\s+by\s+design/i,
        note: "REST APIs are designed to be stateless: each request carries the context needed to process it.",
      },
    ],
    followUpQuestion: "What does statelessness mean in a REST API, and how do HTTP methods and status codes communicate intent?",
  },
  {
    name: "CORS",
    concepts: [
      {
        label: "browser same-origin policy",
        terms: ["same-origin", "same origin", "browser", "different domain", "different port", "different origin", "cross-origin", "cross origin"],
      },
      {
        label: "server allow headers",
        terms: ["access-control", "allow-origin", "response header", "headers", "allowlist", "allows the origin"],
      },
      {
        label: "preflight OPTIONS check",
        terms: ["preflight", "options request", "options", "checks permission"],
      },
      {
        label: "allowed methods and credentials",
        terms: ["allowed methods", "credentials", "cookies", "content-type", "blocks the response"],
      },
    ],
    contradictions: [
      {
        pattern: /cors\s+is\s+(a\s+)?(database|sql|encryption|firewall)|enforced\s+only\s+by\s+(curl|postman)/i,
        note: "CORS is a browser-enforced security mechanism controlled by HTTP response headers from the server.",
      },
    ],
    followUpQuestion: "Why does the browser sometimes send a preflight OPTIONS request before a cross-origin POST, and what headers must the server return?",
  },
  {
    name: "JWT vs Session Auth",
    concepts: [
      {
        label: "stateless signed token (JWT)",
        terms: ["jwt", "signed token", "stateless", "signature", "payload", "claims", "self-contained", "client stores"],
      },
      {
        label: "server-side session state",
        terms: ["session", "stored on the server", "server stores", "session id", "stateful", "database", "redis"],
      },
      {
        label: "cookies or Authorization header",
        terms: ["cookie", "authorization header", "bearer", "sent with each request"],
      },
      {
        label: "revocation and scaling trade-offs",
        terms: ["revoke", "revocation", "logout", "invalidate", "expiration", "scale", "horizontal"],
      },
    ],
    contradictions: [
      {
        pattern: /jwt\s+payload\s+is\s+(always\s+)?encrypted\s+by\s+default|sessions?\s+are\s+completely\s+stateless/i,
        note: "Standard JWT payloads are Base64URL-encoded and signed (not encrypted), whereas server sessions are stateful.",
      },
    ],
    followUpQuestion: "What is the main trade-off between stateless JWT authentication and server-side sessions when you need to revoke a user's access immediately?",
  },
  {
    name: "SQL Joins",
    concepts: [
      {
        label: "combining rows across tables",
        terms: ["combine", "combines", "combining", "merge", "join tables", "two tables", "multiple tables", "rows from"],
      },
      {
        label: "matching keys (ON condition)",
        terms: ["foreign key", "primary key", "matching key", "shared column", "related column", "matching value", "on condition"],
      },
      {
        label: "INNER vs OUTER joins",
        terms: ["inner join", "left join", "right join", "outer join", "full join", "inner", "left", "outer"],
      },
      {
        label: "unmatched rows and NULLs",
        terms: ["null", "unmatched", "no match", "missing match", "keep all rows", "preserves"],
      },
    ],
    contradictions: [
      {
        pattern: /inner\s+join\s+keeps?\s+(all\s+)?unmatched\s+rows|left\s+join\s+deletes?\s+rows\s+from\s+the\s+database/i,
        note: "INNER JOIN returns only matching rows, while LEFT JOIN keeps unmatched left-table rows with NULLs and does not delete data.",
      },
    ],
    followUpQuestion: "What is the practical difference between an INNER JOIN and a LEFT JOIN when a row in the left table has no matching key in the right table?",
  },
  {
    name: "Database Indexing",
    concepts: [
      {
        label: "faster read lookups",
        terms: ["faster", "speed up", "quick lookup", "find rows", "select", "where clause", "read performance"],
      },
      {
        label: "index structure (B-tree)",
        terms: ["b-tree", "btree", "tree", "sorted structure", "lookup table", "pointers", "book index"],
      },
      {
        label: "avoiding full table scans",
        terms: ["full table scan", "table scan", "scanning every row", "checking every row", "skip rows"],
      },
      {
        label: "write and storage overhead",
        terms: ["slower writes", "insert", "update", "write overhead", "extra storage", "disk space", "maintain"],
      },
    ],
    contradictions: [
      {
        pattern: /indexes?\s+make\s+writes?\s+(always\s+)?faster\s+with\s+zero\s+overhead|uses?\s+no\s+extra\s+(disk|storage|space)/i,
        note: "Indexes speed up reads but consume extra storage and add maintenance overhead on inserts, updates, and deletes.",
      },
    ],
    followUpQuestion: "Why can adding too many indexes slow down write-heavy tables even though they speed up SELECT queries?",
  },
  {
    name: "ACID Transactions",
    concepts: [
      {
        label: "atomicity (all-or-nothing)",
        terms: ["atomic", "atomicity", "all or nothing", "all-or-nothing", "rollback", "rolls back", "undo everything"],
      },
      {
        label: "consistency (valid constraints)",
        terms: ["consistent", "consistency", "constraints", "valid state", "rules", "integrity"],
      },
      {
        label: "isolation (concurrent safety)",
        terms: ["isolated", "isolation", "concurrent", "at the same time", "interfere", "separate"],
      },
      {
        label: "durability (persisted commits)",
        terms: ["durable", "durability", "committed", "survives a crash", "power loss", "saved to disk", "permanent"],
      },
    ],
    contradictions: [
      {
        pattern: /atomicity\s+means\s+partial\s+updates?\s+are\s+kept|durability\s+means\s+data\s+is\s+lost\s+after\s+commit/i,
        note: "Atomicity ensures a failed transaction rolls back completely, and durability ensures committed data survives crashes.",
      },
    ],
    followUpQuestion: "Can you walk through a bank transfer example to explain how atomicity and isolation protect data integrity?",
  },
  {
    name: "Caching Basics",
    concepts: [
      {
        label: "fast temporary storage",
        terms: ["in memory", "in-memory", "ram", "faster", "reduce latency", "temporary", "frequently accessed", "avoid recomputing"],
      },
      {
        label: "cache hit vs cache miss",
        terms: ["cache hit", "cache miss", "hit", "miss", "fallback to database", "fetch from origin"],
      },
      {
        label: "TTL and invalidation",
        terms: ["ttl", "time to live", "expire", "expiration", "invalidat", "stale data", "outdated"],
      },
      {
        label: "eviction policies",
        terms: ["evict", "eviction", "lru", "least recently used", "lfu", "capacity", "full"],
      },
    ],
    contradictions: [
      {
        pattern: /cache\s+is\s+the\s+permanent\s+primary\s+database|cached\s+data\s+never\s+becomes?\s+stale/i,
        note: "A cache is a fast temporary layer that can become stale and requires TTL or invalidation strategies.",
      },
    ],
    followUpQuestion: "How do cache invalidation and TTL help prevent stale reads, and what happens during a cache miss?",
  },
];

function normalizeTopicKey(topic: string): string {
  return topic.trim().replace(/\s+/g, " ").toLowerCase();
}

const TOPIC_PROFILE_MAP: Record<string, TopicFallbackProfile> = Object.fromEntries(
  TOPIC_PROFILES.map((profile) => [normalizeTopicKey(profile.name), profile]),
);

function findTopicProfile(topic: string): TopicFallbackProfile | undefined {
  return TOPIC_PROFILE_MAP[normalizeTopicKey(topic)];
}

function isPlausibleWord(token: string): boolean {
  if (KNOWN_SHORT_TERMS.has(token)) {
    return true;
  }
  if (token.length < 2 || /(.)\1{3,}/.test(token)) {
    return false;
  }
  if (!/[aeiouy]/.test(token)) {
    return false;
  }
  if (/[bcdfghjklmnpqrstvwxz]{5,}/.test(token)) {
    return false;
  }
  return true;
}

function isGibberishInput(text: string, matchedConceptCount: number): boolean {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 10) {
    return true;
  }
  const weirdChars = compact.replace(/[a-zA-Z.,;:!?'"()\-/\s]/g, "").length;
  const weirdRatio = weirdChars / compact.length;
  if (weirdRatio > 0.35 && matchedConceptCount === 0) {
    return true;
  }

  const rawWords = text
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z]/g, ""))
    .filter(Boolean);

  if (rawWords.length < 4) {
    return true;
  }

  const plausibleCount = rawWords.filter(isPlausibleWord).length;
  const plausibleRatio = plausibleCount / rawWords.length;
  const knownExplainCount = rawWords.filter((word) => EXPLANATION_WORDS.has(word)).length;

  return plausibleRatio < 0.55 || (knownExplainCount === 0 && matchedConceptCount === 0);
}

function isKeywordStuffed(text: string, matchedConceptCount: number): boolean {
  const alphaWords = text
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z]/g, ""))
    .filter(Boolean);

  if (alphaWords.length < 4) {
    return false;
  }

  const explanationWordCount = alphaWords.filter((word) => EXPLANATION_WORDS.has(word)).length;
  const explanationRatio = explanationWordCount / alphaWords.length;

  return matchedConceptCount >= 1 && (explanationWordCount === 0 || (alphaWords.length >= 6 && explanationRatio < 0.12));
}

async function postJson<TRequest, TResponse>(
  path: string,
  payload: TRequest,
  offlineMessage: string,
): Promise<TResponse> {
  let response: Response;

  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiRequestError(offlineMessage, { isOffline: true });
  }

  if (!response.ok) {
    let errorMessage = `The service returned an error (${response.status}). Please try again.`;
    try {
      const body = (await response.json()) as Partial<ApiErrorResponse>;
      if (typeof body.error === "string" && body.error.trim().length > 0) {
        errorMessage = body.error.trim();
      }
    } catch {
      errorMessage = `The service returned an error (${response.status}). Please try again.`;
    }
    throw new ApiRequestError(errorMessage, {
      isOffline: false,
      status: response.status,
    });
  }

  return (await response.json()) as TResponse;
}

export function evaluateExplanation(request: EvaluationRequest): Promise<EvaluationResponse> {
  if (!API_BASE_URL) {
    return Promise.resolve(buildOfflineEvaluationFallback(request));
  }
  return postJson<EvaluationRequest, EvaluationResponse>(
    "/api/evaluate",
    request,
    "The evaluation service is currently unavailable.",
  );
}

export function submitFollowUp(
  request: FollowUpRequest,
  currentScore: number = 0,
): Promise<FollowUpResponse> {
  if (!API_BASE_URL) {
    return Promise.resolve(buildOfflineFollowUpFallback(request, currentScore));
  }
  return postJson<FollowUpRequest, FollowUpResponse>(
    "/api/follow-up",
    request,
    "The follow-up service is currently unavailable.",
  );
}

export function buildOfflineEvaluationFallback(request: EvaluationRequest): EvaluationResponse {
  const profile = findTopicProfile(request.topic);
  const topic = profile?.name ?? (request.topic.trim() || "this topic");
  const explanation = request.explanation.trim();
  const explanationLower = explanation.toLowerCase();

  const concepts = profile?.concepts ?? [];
  const missingConcepts = concepts
    .filter((concept) => !concept.terms.some((term) => explanationLower.includes(term)))
    .map((concept) => concept.label);
  const coveredCount = concepts.length - missingConcepts.length;

  const followUpQuestion =
    profile?.followUpQuestion ??
    `Can you walk through a concrete example of ${topic} and explain why each step works?`;

  if (isGibberishInput(explanation, coveredCount)) {
    return {
      score: 12,
      missing_concepts: missingConcepts,
      misconception_flag: false,
      feedback: `Your input is too unclear to evaluate for ${topic}. Try explaining how it works in a few plain English sentences.`,
      follow_up_question: followUpQuestion,
    };
  }

  const matchedContradiction = profile?.contradictions.find((rule) => rule.pattern.test(explanation));
  const hasAbsoluteClaim = /\b(always|never|only|impossible)\b/i.test(explanation);

  if (matchedContradiction) {
    const allConceptLabels = concepts.map((concept) => concept.label);
    return {
      score: Math.min(25, 14 + Math.min(coveredCount, 2) * 3),
      missing_concepts: allConceptLabels,
      misconception_flag: true,
      feedback: `${matchedContradiction.note}${allConceptLabels.length > 0 ? ` Review ${allConceptLabels.join(", ")} for ${topic}.` : ""}`,
      follow_up_question: followUpQuestion,
    };
  }

  if (isKeywordStuffed(explanation, coveredCount)) {
    return {
      score: 20,
      missing_concepts: missingConcepts,
      misconception_flag: hasAbsoluteClaim,
      feedback: `It looks like you listed keywords without explaining how they connect. Write a couple of complete sentences describing how ${topic} works and why.`,
      follow_up_question: followUpQuestion,
    };
  }

  const words = explanation.split(/\s+/).filter(Boolean);
  const alphaWords = words.map((word) => word.toLowerCase().replace(/[^a-z]/g, "")).filter(Boolean);
  const explanationWordCount = alphaWords.filter((word) => EXPLANATION_WORDS.has(word)).length;
  const reasoningHits = REASONING_PHRASES.filter((phrase) => explanationLower.includes(phrase)).length;
  const sentences = (explanation.match(/[.!?]+/g) ?? []).length;

  const coverageScore =
    concepts.length > 0 ? Math.round((coveredCount / concepts.length) * 65) : 30;
  const verbPoints = Math.min(10, explanationWordCount * 2);
  const reasoningPoints = Math.min(8, reasoningHits * 3);
  const clarityPoints = Math.min(7, (words.length >= 12 ? 4 : 2) + Math.min(3, sentences));
  const depthBonus = coveredCount >= 3 && explanationWordCount >= 4 ? 5 : 0;

  let score = Math.min(95, coverageScore + verbPoints + reasoningPoints + clarityPoints + depthBonus);
  if (concepts.length > 0 && coveredCount === 0) {
    score = Math.min(24, score);
  }
  if (hasAbsoluteClaim) {
    score = Math.max(15, score - 5);
  }

  const opening =
    score >= 80
      ? "Strong explanation"
      : score >= 60
        ? "Good start"
        : "You are beginning to build your explanation";
  const detail =
    missingConcepts.length === 0
      ? `You covered the core concepts of ${topic}.`
      : `Consider connecting your explanation to ${missingConcepts.join(", ")}.`;
  const misconceptionTip = hasAbsoluteClaim
    ? " Double-check whether absolute terms like 'always' or 'never' leave room for edge cases."
    : "";

  return {
    score,
    missing_concepts: missingConcepts,
    misconception_flag: hasAbsoluteClaim,
    feedback: `${opening}. ${detail}${misconceptionTip}`,
    follow_up_question: followUpQuestion,
  };
}

export function buildOfflineFollowUpFallback(
  request: FollowUpRequest,
  currentScore: number,
): FollowUpResponse {
  const profile = findTopicProfile(request.topic);
  const topic = profile?.name ?? (request.topic.trim() || "this topic");
  const answer = request.answer.trim();
  const answerLower = answer.toLowerCase();
  const concepts = profile?.concepts ?? [];
  const matchedConcepts = concepts.filter((concept) =>
    concept.terms.some((term) => answerLower.includes(term)),
  ).length;
  const answerWords = answer.split(/\s+/).filter(Boolean).length;

  if (isGibberishInput(answer, matchedConcepts)) {
    return {
      updated_score: currentScore,
      resolved: false,
      feedback: `Your follow-up answer looks unclear. Try answering in one or two plain English sentences about ${topic}.`,
      next_question: request.student_question || profile?.followUpQuestion || `Can you give a concrete example of ${topic}?`,
    };
  }

  const matchedContradiction = profile?.contradictions.find((rule) => rule.pattern.test(answer));
  if (matchedContradiction) {
    return {
      updated_score: currentScore,
      resolved: false,
      feedback: matchedContradiction.note,
      next_question: request.student_question || profile?.followUpQuestion || `Can you revisit how ${topic} works with a concrete example?`,
    };
  }

  if (isKeywordStuffed(answer, matchedConcepts)) {
    return {
      updated_score: currentScore,
      resolved: false,
      feedback: `Connect those terms in a complete sentence explaining how ${topic} works in this scenario.`,
      next_question: request.student_question || profile?.followUpQuestion || `Can you explain ${topic} in a complete sentence?`,
    };
  }

  const resolved = answerWords >= 10 && (matchedConcepts >= 1 || concepts.length === 0);
  const boost = resolved ? Math.min(18, 8 + matchedConcepts * 4) : matchedConcepts > 0 ? 4 : 0;
  const updatedScore = Math.min(98, currentScore + boost);

  return {
    updated_score: updatedScore,
    resolved,
    feedback: resolved
      ? `Your follow-up meaningfully deepens your explanation of ${topic}.`
      : `You are on the right track for ${topic}; add a bit more detail connecting your answer to the core concepts.`,
    next_question: resolved
      ? `How would you apply ${topic} to a new edge case or real-world scenario?`
      : `What specific example would best illustrate ${topic} here?`,
  };
}
