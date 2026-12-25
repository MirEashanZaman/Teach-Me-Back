use axum::{
    extract::Json,
    http::{header::CONTENT_TYPE, HeaderValue, Method},
    routing::{get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use tower_http::cors::CorsLayer;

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
    "algorithm", "array", "ascending", "base", "binary", "bound", "bounds", "branch", "cache",
    "case", "compare", "comparison", "complexity", "condition", "constant", "data", "discard",
    "divide", "element", "eliminate", "eliminates", "eliminating", "function", "graph", "half",
    "halve", "halves", "halving", "hash", "high", "index", "input", "interval", "iterate",
    "iteration", "key", "left", "linear", "list", "log", "logarithmic", "loop", "low", "memory",
    "mid", "middle", "midpoint", "monotonic", "node", "order", "ordered", "output", "parameter",
    "pointer", "pointers", "queue", "range", "recursion", "recursive", "repeat", "repeatedly",
    "right", "runtime", "search", "sort", "sorted", "space", "split", "stack", "state", "step",
    "steps", "structure", "target", "time", "tree", "value", "variable",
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

async fn health() -> &'static str {
    "ok"
}

async fn evaluate(Json(request): Json<EvaluateRequest>) -> Json<EvaluateResponse> {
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

    Json(EvaluateResponse {
        score: summary.score,
        missing_concepts: summary.missing_concepts,
        misconception_flag: summary.misconception_flag,
        feedback,
        follow_up_question: follow_up_question(topic),
    })
}

async fn follow_up(Json(request): Json<FollowUpRequest>) -> Json<FollowUpResponse> {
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

    Json(FollowUpResponse {
        updated_score,
        resolved,
        feedback,
        next_question,
    })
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
    let lower = topic.to_lowercase();
    if lower.contains("binary") && lower.contains("search") {
        BINARY_SEARCH_CONCEPTS
    } else {
        &[]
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
    format!(
        "Can you give a specific example of {} and explain why it works that way?",
        topic_label(topic)
    )
}

#[tokio::main]
async fn main() {
    let cors = CorsLayer::new()
        .allow_origin(HeaderValue::from_static("http://localhost:3000"))
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([CONTENT_TYPE]);
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/evaluate", post(evaluate))
        .route("/api/follow-up", post(follow_up))
        .layer(cors);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4000")
        .await
        .expect("failed to bind to 127.0.0.1:4000");
    axum::serve(listener, app)
        .await
        .expect("server failed");
}
