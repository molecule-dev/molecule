"""Task instructions shared by Gemini and EmbeddingGemma embeddings."""

from molecule_api.ai_embeddings import EmbeddingInputType, EmbeddingTask

_TASKS: dict[EmbeddingTask, str] = {
    "search": "search result",
    "question-answering": "question answering",
    "fact-checking": "fact checking",
    "code-retrieval": "code retrieval",
    "classification": "classification",
    "clustering": "clustering",
    "similarity": "sentence similarity",
}
_SYMMETRIC = frozenset({"classification", "clustering", "similarity"})


def apply_task_prefix(
    text: str, task: EmbeddingTask, input_type: EmbeddingInputType
) -> str:
    if text.startswith(("task: ", "title: ")):
        return text
    if input_type == "query" or task in _SYMMETRIC:
        return f"task: {_TASKS[task]} | query: {text}"
    return f"title: none | text: {text}"


def is_embedding_task(value: str) -> bool:
    return value in _TASKS
