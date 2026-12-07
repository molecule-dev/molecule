"""Draft replies and new email messages through an app's AI bond."""

from typing import Literal, NotRequired, TypedDict

from molecule_api.bond import BondRegistry
from molecule_api.structured_chat import parse_chat_json, prompt_text

type EmailTone = Literal[
    "professional", "friendly", "concise", "persuasive", "apologetic", "enthusiastic"
]
type EmailLength = Literal["short", "medium", "long"]

ReplyMessage = TypedDict(
    "ReplyMessage", {"from": NotRequired[str], "subject": NotRequired[str], "body": str}
)


class EmailDraft(TypedDict):
    subject: str
    body: str
    reasoning: NotRequired[str]


class ComposeOptions(TypedDict):
    brief: str
    tone: NotRequired[EmailTone]
    length: NotRequired[EmailLength]
    audience: NotRequired[str]
    inReplyTo: NotRequired[ReplyMessage]
    senderName: NotRequired[str]
    model: NotRequired[str]


_LENGTH: dict[EmailLength, str] = {
    "short": "3–5 sentences, no fluff",
    "medium": "1–2 short paragraphs",
    "long": "2–4 paragraphs, with context and a clear ask",
}
_TONE: dict[EmailTone, str] = {
    "professional": "measured, neutral, polite",
    "friendly": "warm, conversational, first names",
    "concise": "bullet-pointed when helpful, direct, no preamble",
    "persuasive": "lead with value, anticipate objections",
    "apologetic": "acknowledges the issue early, owns it, offers remediation",
    "enthusiastic": "energetic but not over-the-top",
}


class EmailComposer:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    async def compose_email(self, options: ComposeOptions) -> EmailDraft:
        tone, length = (
            options.get("tone", "professional"),
            options.get("length", "medium"),
        )
        sender = options.get("senderName", "the user")
        audience = options.get("audience", "a general professional audience")
        reply_block = ""
        if (previous := options.get("inReplyTo")) is not None:
            reply_block = (
                "\nThis is a REPLY to the following message:\n"
                f"From: {previous.get('from', '(unknown)')}\nSubject: {previous.get('subject', '(no subject)')}\n"
                f"{previous['body']}\n"
            )
        prompt = (
            f"You are drafting an email on behalf of {sender}.\n\n"
            f"Brief: {options['brief']}\nAudience: {audience}\nTone: {tone} — {_TONE[tone]}\n"
            f"Length: {length} — {_LENGTH[length]}\n{reply_block}\n"
            'Respond with ONLY a JSON object:\n{\n  "subject": "...",\n  "body": "...",\n  "reasoning": "..."\n}\n\n'
            "Body should be the email text (no headers). Use \\n for line breaks. End with the sender's name if a sender was specified."
        )
        raw = await prompt_text(self._bonds, prompt, options.get("model"), 0.4)
        draft = parse_chat_json(raw)
        if (
            isinstance(draft, dict)
            and isinstance(subject := draft.get("subject"), str)
            and isinstance(body := draft.get("body"), str)
        ):
            result: EmailDraft = {"subject": subject, "body": body}
            if isinstance(reasoning := draft.get("reasoning"), str):
                result["reasoning"] = reasoning
            return result
        return {"subject": "(draft failed)", "body": raw, "reasoning": "malformed JSON"}
