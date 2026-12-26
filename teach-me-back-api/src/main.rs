use std::sync::Arc;

use axum::{
    extract::{Json, State},
    http::{header::CONTENT_TYPE, HeaderValue, Method, StatusCode},
    routing::{get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use tower_http::cors::CorsLayer;

const MAX_TOPIC_LEN: usize = 120;
const MAX_TEXT_LEN: usize = 4000;
const SUPPORTED_TOPICS: &[&str] = &[
    "Binary Search",
    "Recursion",
    "Hash Tables",
    "Big-O Notation",
    "Breadth-First Search (BFS)",
    "Depth-First Search (DFS)",
    "Sorting Algorithms",
    "Stack vs Queue",
    "HTTP GET vs POST",
    "REST API Principles",
    "CORS",
    "JWT vs Session Auth",
    "SQL Joins",
    "Database Indexing",
    "ACID Transactions",
    "Caching Basics",
];

#[derive(Deserialize)]
struct EvaluateRequest {
    topic: String,
    explanation: String,
}

#[derive(Serialize)]
struct EvaluateResponse {
    score: u8,
    missing_concepts: Vec<String>,
    misconception_flag: bool,
    feedback: String,
    follow_up_question: String,
}

#[derive(Deserialize)]
struct FollowUpRequest {
    topic: String,
    explanation: String,
    student_question: String,
    answer: String,
}

#[derive(Serialize)]
struct FollowUpResponse {
    updated_score: u8,
    resolved: bool,
    feedback: String,
    next_question: String,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

trait EvaluationStrategy: Send + Sync {
    fn evaluate(&self, request: &EvaluateRequest) -> EvaluateResponse;
    fn evaluate_follow_up(&self, request: &FollowUpRequest) -> FollowUpResponse;
}

struct HeuristicEvaluationStrategy;

impl EvaluationStrategy for HeuristicEvaluationStrategy {
    fn evaluate(&self, request: &EvaluateRequest) -> EvaluateResponse {
        let topic = request.topic.trim();
        let explanation = request.explanation.trim();
        let words = word_count(explanation);
        let summary = evaluate_summary(topic, explanation);
        let feedback = evaluation_feedback(
            summary.score,
            words,
            &summary.missing_concepts,
            summary.misconception_flag,
            topic,
        );

        EvaluateResponse {
            score: summary.score,
            missing_concepts: summary.missing_concepts,
            misconception_flag: summary.misconception_flag,
            feedback,
            follow_up_question: follow_up_question(topic),
        }
    }

    fn evaluate_follow_up(&self, request: &FollowUpRequest) -> FollowUpResponse {
        let original_score = evaluate_summary(request.topic.trim(), request.explanation.trim()).score;
        let answer = request.answer.trim();
        let answer_words = word_count(answer);
        let answer_lower = answer.to_lowercase();
        let topic_tokens = topic_keywords(&request.topic);
        let concept_rules = topic_concept_rules(&request.topic);
        let relevant = topic_tokens.is_empty()
            || topic_tokens
                .iter()
                .any(|token| answer_lower.contains(token.as_str()))
            || concept_rules.iter().any(|rule| {
                rule.terms
                    .iter()
                    .any(|term| answer_lower.contains(term))
            });
        let resolved = answer_words >= 12 && relevant;
        let improvement = if resolved {
            (answer_words.min(40) / 2 + 8) as u8
        } else if answer_words > 0 && relevant {
            5
        } else {
            0
        };
        let updated_score = original_score.saturating_add(improvement).min(100);
        let feedback = if resolved {
            format!(
                "Your response meaningfully addresses your question about {}. You added useful detail; strengthen it further with a concrete example or a link to the bigger idea.",
                topic_label(&request.topic)
            )
        } else if answer_words == 0 {
            "I need a little more in your answer to assess whether that question is resolved. Try explaining your reasoning in a few sentences.".to_string()
        } else {
            format!(
                "You have started answering your question about {}. Add a few more sentences and connect your reasoning directly to the topic.",
                topic_label(&request.topic)
            )
        };
        let next_question = if resolved {
            format!(
                "How would you use your explanation of {} to predict what happens in a new example?",
                topic_label(&request.topic)
            )
        } else if request.student_question.trim().is_empty() {
            follow_up_question(&request.topic)
        } else {
            format!(
                "What evidence or example would help you answer this question about {}: {}?",
                topic_label(&request.topic),
                request.student_question.trim().trim_end_matches('?')
            )
        };

        FollowUpResponse {
            updated_score,
            resolved,
            feedback,
            next_question,
        }
    }
}

struct EvaluatorService {
    strategy: Arc<dyn EvaluationStrategy>,
}

impl EvaluatorService {
    fn new(strategy: Arc<dyn EvaluationStrategy>) -> Self {
        Self { strategy }
    }

    fn evaluate(&self, request: EvaluateRequest) -> Result<EvaluateResponse, String> {
        validate_topic(&request.topic)?;
        validate_field(&request.explanation, "Explanation", MAX_TEXT_LEN)?;
        Ok(self.strategy.evaluate(&request))
    }

    fn follow_up(&self, request: FollowUpRequest) -> Result<FollowUpResponse, String> {
        validate_topic(&request.topic)?;
        validate_field(&request.explanation, "Explanation", MAX_TEXT_LEN)?;
        validate_field(&request.student_question, "Student question", MAX_TEXT_LEN)?;
        validate_field(&request.answer, "Answer", MAX_TEXT_LEN)?;
        Ok(self.strategy.evaluate_follow_up(&request))
    }
}

fn validate_topic(topic: &str) -> Result<(), String> {
    validate_field(topic, "Topic", MAX_TOPIC_LEN)?;
    if canonical_supported_topic(topic).is_none() {
        return Err("Unsupported topic. Choose one of the available topics.".to_string());
    }
    Ok(())
}

fn canonical_supported_topic(topic: &str) -> Option<&'static str> {
    let trimmed = topic.trim();
    SUPPORTED_TOPICS
        .iter()
        .copied()
        .find(|supported| supported.eq_ignore_ascii_case(trimmed))
}

fn validate_field(value: &str, name: &str, max_len: usize) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{name} is required and cannot be empty."));
    }
    if trimmed.chars().count() > max_len {
        return Err(format!("{name} must be {max_len} characters or fewer."));
    }
    Ok(())
}

struct EvaluationSummary {
    score: u8,
    missing_concepts: Vec<String>,
    misconception_flag: bool,
}

struct ConceptRule {
    label: &'static str,
    terms: &'static [&'static str],
}

const STOP_WORDS: &[&str] = &[
    "a", "about", "after", "all", "also", "an", "and", "any", "are", "as", "at", "be", "been",
    "before", "being", "both", "but", "by", "can", "could", "did", "do", "does", "down", "each",
    "for", "from", "had", "has", "have", "how", "if", "in", "into", "is", "it", "its", "just",
    "more", "most", "no", "not", "of", "off", "on", "or", "out", "over", "should", "so", "some",
    "such", "than", "that", "the", "their", "them", "then", "there", "these", "they", "this",
    "those", "to", "too", "under", "up", "very", "was", "we", "were", "what", "when", "where",
    "which", "who", "why", "will", "with", "would", "you", "your",
];

const TECHNICAL_TERMS: &[&str] = &[
    "acid", "algorithm", "amortized", "array", "ascending", "asymptotic", "atomicity", "auth",
    "authentication", "average", "backtrack", "backtracking", "base", "bfs", "binary", "body",
    "bound", "bounds", "branch", "btree", "bucket", "buckets", "cache", "cached", "caching",
    "call", "calls", "case", "chaining", "collision", "collisions", "column", "combine", "commit",
    "compare", "comparison", "complexity", "concurrent", "condition", "consistency", "constant",
    "constants", "cookie", "cookies", "cors", "create", "data", "delete", "dequeue", "dfs",
    "discard", "divide", "dominant", "durability", "element", "eliminate", "eliminates",
    "eliminating", "endpoint", "enqueue", "eviction", "fetch", "fifo", "foreign", "frame", "full",
    "function", "get", "graph", "growth", "half", "halve", "halves", "halving", "hash", "header",
    "headers", "high", "hit", "http", "idempotent", "index", "indexing", "inner", "input",
    "interval", "invalidation", "isolation", "iterate", "iteration", "join", "joins", "jwt",
    "key", "keys", "left", "level", "lifo", "linear", "list", "log", "logarithmic", "lookup",
    "loop", "low", "lru", "map", "mapping", "match", "matching", "memory", "merge", "mergesort",
    "mid", "middle", "midpoint", "miss", "monotonic", "node", "null", "options", "order",
    "ordered", "origin", "origins", "outer", "output", "pair", "parameter", "parameters",
    "partition", "payload", "pivot", "pointer", "pointers", "pop", "post", "preflight", "primary",
    "probing", "push", "put", "quadratic", "query", "queue", "quicksort", "range", "read",
    "recursion", "recursive", "reduce", "repeat", "repeatedly", "request", "resource", "resources",
    "rest", "retrieve", "return", "revoke", "revocation", "right", "rollback", "row", "rows",
    "runtime", "safe", "scale", "scales", "scaling", "scan", "search", "self", "session",
    "shortest", "signature", "slot", "sort", "sorted", "sorting", "space", "split", "sql",
    "stable", "stack", "state", "stateless", "status", "step", "steps", "structure", "subproblem",
    "table", "tables", "target", "terminate", "time", "token", "transaction", "transactions",
    "traversal", "tree", "ttl", "unmatched", "unwind", "upper", "uri", "url", "value", "variable",
    "visited", "worst",
];

const BINARY_SEARCH_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "sorted input",
        terms: &["sorted", "ordered", "ascending", "monotonic"],
    },
    ConceptRule {
        label: "middle element",
        terms: &["middle", "midpoint", "mid", "center"],
    },
    ConceptRule {
        label: "halving the search space",
        terms: &["half", "halve", "halves", "halving", "divide", "split", "eliminat", "discard"],
    },
    ConceptRule {
        label: "target comparison",
        terms: &["target", "compare", "comparison", "greater", "less", "smaller", "larger", "match"],
    },
    ConceptRule {
        label: "logarithmic time",
        terms: &["log", "logarithmic", "o(log"],
    },
];

const RECURSION_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "base case",
        terms: &["base", "stop", "terminat", "exit"],
    },
    ConceptRule {
        label: "recursive self-call",
        terms: &["itself", "self", "recursive", "recursion", "calls itself"],
    },
    ConceptRule {
        label: "smaller subproblem",
        terms: &["smaller", "subproblem", "reduce", "shrink", "progress", "closer"],
    },
    ConceptRule {
        label: "call stack",
        terms: &["stack", "frame", "unwind", "return", "memory"],
    },
];

const HTTP_GET_POST_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "retrieving data with GET",
        terms: &["retrieve", "read", "fetch", "get"],
    },
    ConceptRule {
        label: "sending or creating data with POST",
        terms: &["create", "submit", "send", "post", "modify", "update"],
    },
    ConceptRule {
        label: "query parameters vs request body",
        terms: &["url", "query", "parameter", "body", "payload"],
    },
    ConceptRule {
        label: "idempotency and safety",
        terms: &["idempotent", "safe", "side effect", "cache", "cached", "bookmark"],
    },
];

const HASH_TABLES_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "key-value mapping",
        terms: &["key", "value", "pair", "map", "mapping", "lookup"],
    },
    ConceptRule {
        label: "hash function and buckets",
        terms: &["hash", "index", "bucket", "slot", "array"],
    },
    ConceptRule {
        label: "collision handling",
        terms: &["collision", "chaining", "probing", "linked", "conflict"],
    },
    ConceptRule {
        label: "average O(1) lookup",
        terms: &["o(1)", "constant", "average", "fast", "amortized"],
    },
];

const BIG_O_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "growth rate with input size",
        terms: &["growth", "scale", "scales", "scaling", "input", "size"],
    },
    ConceptRule {
        label: "upper bound or worst case",
        terms: &["worst", "upper", "bound", "asymptotic", "limit"],
    },
    ConceptRule {
        label: "dropping constants and lower-order terms",
        terms: &["constant", "constants", "dominant", "ignore", "drop", "lower"],
    },
    ConceptRule {
        label: "time or space complexity",
        terms: &["time", "space", "memory", "complexity", "o(1)", "o(n)", "o(log", "quadratic", "linear", "logarithmic"],
    },
];

const SQL_JOINS_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "combining rows across tables",
        terms: &["combine", "combining", "merge", "multiple", "tables", "rows"],
    },
    ConceptRule {
        label: "matching keys or join condition",
        terms: &["key", "foreign", "primary", "matching", "match", "column"],
    },
    ConceptRule {
        label: "INNER vs OUTER join types",
        terms: &["inner", "left", "right", "outer", "full"],
    },
    ConceptRule {
        label: "unmatched rows and NULLs",
        terms: &["null", "unmatched", "missing", "preserve", "keep", "all rows"],
    },
];

const BFS_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "level-by-level traversal",
        terms: &["level", "layer", "neighbors", "breadth", "closest"],
    },
    ConceptRule {
        label: "FIFO queue",
        terms: &["queue", "fifo", "enqueue", "dequeue"],
    },
    ConceptRule {
        label: "visited node tracking",
        terms: &["visited", "cycle", "cycles", "seen", "revisit"],
    },
    ConceptRule {
        label: "shortest path in unweighted graphs",
        terms: &["shortest", "unweighted", "distance", "minimum"],
    },
];

const DFS_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "deep branch exploration",
        terms: &["deep", "depth", "branch", "path", "far"],
    },
    ConceptRule {
        label: "stack or recursion",
        terms: &["stack", "recursion", "recursive", "lifo"],
    },
    ConceptRule {
        label: "backtracking",
        terms: &["backtrack", "backtracking", "dead end", "unwind", "return"],
    },
    ConceptRule {
        label: "visited node tracking",
        terms: &["visited", "cycle", "cycles", "seen", "revisit"],
    },
];

const SORTING_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "ordering elements",
        terms: &["order", "ordered", "ascending", "descending", "sorted", "arrange"],
    },
    ConceptRule {
        label: "comparison or partitioning",
        terms: &["compare", "swap", "merge", "pivot", "partition", "divide"],
    },
    ConceptRule {
        label: "time complexity trade-offs",
        terms: &["o(n log", "n log n", "quadratic", "o(n^2", "quicksort", "mergesort", "complexity"],
    },
    ConceptRule {
        label: "space or stability trade-offs",
        terms: &["space", "memory", "in-place", "in place", "stable", "stability"],
    },
];

const STACK_QUEUE_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "LIFO stack ordering",
        terms: &["lifo", "last in", "stack", "top"],
    },
    ConceptRule {
        label: "FIFO queue ordering",
        terms: &["fifo", "first in", "queue", "front", "back"],
    },
    ConceptRule {
        label: "push/pop vs enqueue/dequeue",
        terms: &["push", "pop", "enqueue", "dequeue", "insert", "remove"],
    },
    ConceptRule {
        label: "practical use cases",
        terms: &["undo", "call stack", "bfs", "dfs", "scheduling", "buffer", "task"],
    },
];

const REST_API_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "resource-based URIs",
        terms: &["resource", "resources", "uri", "url", "endpoint", "noun"],
    },
    ConceptRule {
        label: "standard HTTP methods",
        terms: &["get", "post", "put", "patch", "delete", "method", "methods"],
    },
    ConceptRule {
        label: "stateless requests",
        terms: &["stateless", "state", "independent", "self-contained"],
    },
    ConceptRule {
        label: "status codes and representations",
        terms: &["status", "json", "representation", "response", "code", "200", "404"],
    },
];

const CORS_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "browser same-origin policy",
        terms: &["same-origin", "same origin", "browser", "origin", "domain", "port", "protocol"],
    },
    ConceptRule {
        label: "response allow headers",
        terms: &["header", "headers", "access-control", "allow-origin", "allowlist"],
    },
    ConceptRule {
        label: "preflight OPTIONS requests",
        terms: &["preflight", "options", "check", "permission"],
    },
    ConceptRule {
        label: "allowed methods and credentials",
        terms: &["method", "methods", "credentials", "cookie", "content-type"],
    },
];

const JWT_SESSION_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "stateless signed token (JWT)",
        terms: &["jwt", "token", "stateless", "signed", "signature", "payload", "claims"],
    },
    ConceptRule {
        label: "server-side session state",
        terms: &["session", "server", "store", "memory", "database", "stateful"],
    },
    ConceptRule {
        label: "transport via headers or cookies",
        terms: &["cookie", "cookies", "header", "authorization", "bearer"],
    },
    ConceptRule {
        label: "revocation and scaling trade-offs",
        terms: &["revoke", "revocation", "logout", "expire", "expiration", "scale", "scaling"],
    },
];

const INDEXING_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "faster read lookups",
        terms: &["fast", "faster", "lookup", "read", "query", "search", "where"],
    },
    ConceptRule {
        label: "index data structure (B-tree)",
        terms: &["b-tree", "btree", "tree", "sorted", "pointer", "structure"],
    },
    ConceptRule {
        label: "avoiding full table scans",
        terms: &["scan", "full table", "rows", "skip"],
    },
    ConceptRule {
        label: "write and storage overhead",
        terms: &["write", "insert", "update", "overhead", "storage", "space", "trade-off", "slower"],
    },
];

const ACID_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "atomicity (all-or-nothing)",
        terms: &["atomic", "atomicity", "all or nothing", "all-or-nothing", "rollback"],
    },
    ConceptRule {
        label: "consistency (valid state)",
        terms: &["consistent", "consistency", "constraint", "constraints", "valid", "rules"],
    },
    ConceptRule {
        label: "isolation (concurrency)",
        terms: &["isolated", "isolation", "concurrent", "concurrency", "interfere", "lock"],
    },
    ConceptRule {
        label: "durability (persisted commits)",
        terms: &["durable", "durability", "commit", "committed", "crash", "disk", "persist"],
    },
];

const CACHING_CONCEPTS: &[ConceptRule] = &[
    ConceptRule {
        label: "fast temporary storage",
        terms: &["memory", "ram", "fast", "faster", "latency", "temporary", "frequent"],
    },
    ConceptRule {
        label: "cache hit vs cache miss",
        terms: &["hit", "miss", "fallback", "origin", "database"],
    },
    ConceptRule {
        label: "expiration or invalidation",
        terms: &["ttl", "expire", "expiration", "invalidate", "invalidation", "stale"],
    },
    ConceptRule {
        label: "eviction policies",
        terms: &["evict", "eviction", "lru", "lfu", "capacity", "size"],
    },
];

async fn health() -> &'static str {
    "ok"
}

async fn evaluate(
    State(service): State<Arc<EvaluatorService>>,
    Json(request): Json<EvaluateRequest>,
) -> Result<Json<EvaluateResponse>, (StatusCode, Json<ErrorResponse>)> {
    service
        .evaluate(request)
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })))
}

async fn follow_up(
    State(service): State<Arc<EvaluatorService>>,
    Json(request): Json<FollowUpRequest>,
) -> Result<Json<FollowUpResponse>, (StatusCode, Json<ErrorResponse>)> {
    service
        .follow_up(request)
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, Json(ErrorResponse { error })))
}

fn evaluate_summary(topic: &str, explanation: &str) -> EvaluationSummary {
    let words = word_count(explanation);
    let explanation_lower = explanation.to_lowercase();
    let meaningful_tokens = meaningful_words(&explanation_lower);
    let concept_rules = topic_concept_rules(topic);

    let (missing_concepts, coverage_score) = if !concept_rules.is_empty() {
        let missing: Vec<String> = concept_rules
            .iter()
            .filter(|rule| {
                !rule
                    .terms
                    .iter()
                    .any(|term| explanation_lower.contains(term))
            })
            .map(|rule| rule.label.to_string())
            .collect();
        let covered = concept_rules.len().saturating_sub(missing.len());
        let score = (covered * 35 / concept_rules.len()) as u8;
        (missing, score)
    } else {
        let concepts = topic_keywords(topic);
        let missing: Vec<String> = concepts
            .iter()
            .filter(|concept| !explanation_lower.contains(concept.as_str()))
            .cloned()
            .collect();
        let covered = concepts.len().saturating_sub(missing.len());
        let score = if concepts.is_empty() {
            20
        } else {
            (covered * 35 / concepts.len()) as u8
        };
        (missing, score)
    };

    let misconception_flag = ["always", "never", "only", "impossible"]
        .iter()
        .any(|term| {
            explanation_lower
                .split_whitespace()
                .any(|word| word.trim_matches(|c: char| !c.is_alphanumeric()) == *term)
        });

    if meaningful_tokens.is_empty() {
        return EvaluationSummary {
            score: 0,
            missing_concepts,
            misconception_flag,
        };
    }

    let word_points = ((words.min(60) * 18) / 60) as u8;
    let meaningful_points = ((meaningful_tokens.len().min(30) * 14) / 30) as u8;
    let length_score = word_points + meaningful_points;

    let mut matched_terms: Vec<&str> = Vec::new();
    for token in &meaningful_tokens {
        if TECHNICAL_TERMS.contains(&token.as_str())
            && !matched_terms.contains(&token.as_str())
        {
            matched_terms.push(token.as_str());
        }
    }
    if explanation_lower.contains("o(log") && !matched_terms.contains(&"o(log") {
        matched_terms.push("o(log");
    }
    let tech_points = (matched_terms.len().min(6) * 3) as u8;

    let sentences = sentence_count(explanation);
    let effective_sentences = if words >= 8 { sentences.max(1) } else { sentences };
    let sentence_points = (effective_sentences.min(4) * 2) as u8;
    let connector_points = [
        "because",
        "therefore",
        "for example",
        "which means",
        "since",
        "until",
        "each step",
        "repeatedly",
        "so that",
        "while",
    ]
    .iter()
    .filter(|phrase| explanation_lower.contains(**phrase))
    .count()
    .min(2) as u8
        * 2;
    let structure_points = (sentence_points + connector_points).min(10);
    let depth_score = (tech_points + structure_points).min(28);

    let score = (coverage_score + length_score + depth_score).min(100);

    EvaluationSummary {
        score,
        missing_concepts,
        misconception_flag,
    }
}

fn topic_concept_rules(topic: &str) -> &'static [ConceptRule] {
    match canonical_supported_topic(topic) {
        Some("Binary Search") => BINARY_SEARCH_CONCEPTS,
        Some("Recursion") => RECURSION_CONCEPTS,
        Some("Hash Tables") => HASH_TABLES_CONCEPTS,
        Some("Big-O Notation") => BIG_O_CONCEPTS,
        Some("Breadth-First Search (BFS)") => BFS_CONCEPTS,
        Some("Depth-First Search (DFS)") => DFS_CONCEPTS,
        Some("Sorting Algorithms") => SORTING_CONCEPTS,
        Some("Stack vs Queue") => STACK_QUEUE_CONCEPTS,
        Some("HTTP GET vs POST") => HTTP_GET_POST_CONCEPTS,
        Some("REST API Principles") => REST_API_CONCEPTS,
        Some("CORS") => CORS_CONCEPTS,
        Some("JWT vs Session Auth") => JWT_SESSION_CONCEPTS,
        Some("SQL Joins") => SQL_JOINS_CONCEPTS,
        Some("Database Indexing") => INDEXING_CONCEPTS,
        Some("ACID Transactions") => ACID_CONCEPTS,
        Some("Caching Basics") => CACHING_CONCEPTS,
        _ => &[],
    }
}

fn meaningful_words(text_lower: &str) -> Vec<String> {
    text_lower
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| word.len() > 2 && !STOP_WORDS.contains(word))
        .map(str::to_string)
        .collect()
}

fn word_count(text: &str) -> usize {
    text.split_whitespace().count()
}

fn sentence_count(text: &str) -> usize {
    text.chars()
        .filter(|character| matches!(character, '.' | '!' | '?'))
        .count()
}

fn topic_keywords(topic: &str) -> Vec<String> {
    let mut keywords = Vec::new();
    for word in meaningful_words(&topic.to_lowercase()) {
        if !keywords.iter().any(|existing| existing == &word) {
            keywords.push(word);
        }
    }
    keywords
}

fn topic_label(topic: &str) -> &str {
    let topic = topic.trim();
    if topic.is_empty() {
        "this topic"
    } else {
        topic
    }
}

fn evaluation_feedback(
    score: u8,
    words: usize,
    missing_concepts: &[String],
    misconception_flag: bool,
    topic: &str,
) -> String {
    let opening = if score >= 80 {
        "Strong explanation"
    } else if score >= 55 {
        "Good start"
    } else {
        "You are beginning to build your explanation"
    };
    let detail = if missing_concepts.is_empty() {
        format!("You addressed the key terms in {}.", topic_label(topic))
    } else {
        format!(
            "Consider connecting your explanation to {}.",
            missing_concepts.join(", ")
        )
    };
    let length_tip = if words < 12 {
        " Add more detail and explain how your ideas connect."
    } else {
        ""
    };
    let misconception_tip = if misconception_flag {
        " Check whether words like 'always' or 'never' leave room for exceptions."
    } else {
        ""
    };
    format!("{opening}. {detail}{length_tip}{misconception_tip}")
}

fn follow_up_question(topic: &str) -> String {
    match canonical_supported_topic(topic) {
        Some("Binary Search") => "Can you walk through an example of Binary Search on a sorted array and explain what happens when the target is not present?".to_string(),
        Some("Recursion") => "What happens in a recursive function if the base case is missing or never reached, and how does the call stack behave?".to_string(),
        Some("Hash Tables") => "How does a hash table handle collisions when two different keys hash to the same bucket, and how can that affect lookup time?".to_string(),
        Some("Big-O Notation") => "Why does Big-O notation drop constant factors and lower-order terms when comparing two algorithms as input size grows?".to_string(),
        Some("Breadth-First Search (BFS)") => "Why does BFS guarantee the shortest path in an unweighted graph, and what role does the queue play?".to_string(),
        Some("Depth-First Search (DFS)") => "When would you choose DFS over BFS, and how do you prevent infinite loops in graphs with cycles?".to_string(),
        Some("Sorting Algorithms") => "How do Merge Sort and Quick Sort differ in worst-case time complexity, space usage, and stability?".to_string(),
        Some("Stack vs Queue") => "Can you give one real-world software use case for a stack and one for a queue, explaining why LIFO or FIFO fits each?".to_string(),
        Some("HTTP GET vs POST") => "Why is HTTP GET considered safe and idempotent while POST is generally not, and when would you choose one over the other?".to_string(),
        Some("REST API Principles") => "What does statelessness mean in a REST API, and how do HTTP methods and status codes communicate intent?".to_string(),
        Some("CORS") => "Why does the browser sometimes send a preflight OPTIONS request before a cross-origin POST, and what headers must the server return?".to_string(),
        Some("JWT vs Session Auth") => "What is the main trade-off between stateless JWT authentication and server-side sessions when you need to revoke a user's access immediately?".to_string(),
        Some("SQL Joins") => "What is the practical difference between an INNER JOIN and a LEFT JOIN when a row in the left table has no matching key in the right table?".to_string(),
        Some("Database Indexing") => "Why can adding too many indexes slow down write-heavy tables even though they speed up SELECT queries?".to_string(),
        Some("ACID Transactions") => "Can you walk through a bank transfer example to explain how atomicity and isolation protect data integrity?".to_string(),
        Some("Caching Basics") => "How do cache invalidation and TTL help prevent stale reads, and what happens during a cache miss?".to_string(),
        _ => format!(
            "Can you give a specific example of {} and explain why it works that way?",
            topic_label(topic)
        ),
    }
}

#[tokio::main]
async fn main() {
    let service = Arc::new(EvaluatorService::new(Arc::new(HeuristicEvaluationStrategy)));
    let cors = CorsLayer::new()
        .allow_origin([
            HeaderValue::from_static("http://localhost:3000"),
            HeaderValue::from_static("http://127.0.0.1:3000"),
        ])
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([CONTENT_TYPE]);
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/evaluate", post(evaluate))
        .route("/api/follow-up", post(follow_up))
        .with_state(service)
        .layer(cors);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4000")
        .await
        .expect("failed to bind to 127.0.0.1:4000");
    axum::serve(listener, app)
        .await
        .expect("server failed");
}
