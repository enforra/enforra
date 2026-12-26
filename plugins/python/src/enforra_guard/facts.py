"""What the rules in Enforra may know about the texts that stay here: a yes or a no to each of these questions.

What was found, and where, is told to nobody. Every pattern goes through a text once, from the beginning to the end,
because a text can have millions of characters.
"""

from __future__ import annotations

import re
from collections.abc import Sequence


def facts_about(texts: Sequence[str]) -> dict[str, bool]:
    credentials = any(map(has_credentials, texts))
    return {
        "contains_credentials": credentials,
        "contains_secrets": credentials,  # some rules use this name and some the other
        "contains_payment_card": any(map(has_payment_card, texts)),
        "contains_bank_account": any(map(has_iban, texts)),
        "contains_government_id": any(map(has_us_social_security_number, texts)),
    }


# Keys and passwords ---------------------------------------------------------------------------------------------------

_KEYS = [
    re.compile(r"-{5}BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-{5}"),
    re.compile(
        r"(?<![A-Za-z0-9])(?:"
        r"(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])"  # AWS
        r"|gh[opsur]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{30}|glpat-[A-Za-z0-9_-]{20}"
        r"|xox[a-z]-(?=[A-Za-z-]{0,9}[0-9])[A-Za-z0-9-]{10}"  # Slack
        r"|AIza[A-Za-z0-9_-]{35}"  # Google
        r"|sk-(?=[A-Za-z_-]{0,40}[0-9])[A-Za-z0-9_-]{20}"  # OpenAI, Anthropic
        r"|[rs]k_live_[A-Za-z0-9]{16}"  # Stripe
        r"|SG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16}"  # SendGrid
        r"|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50}|enf_[a-z]{2,10}_[A-Za-z0-9_-]{16})"
    ),
    # JSON web tokens.
    re.compile(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8}"),
    # "api_key = 8f3a...", "Authorization: Bearer 8f3a...": a long value with a digit in it. "apiKey: string" is none.
    re.compile(
        r"(?:(?:api|access|auth|client|private|secret)[ _-]?(?:access[ _-]?)?(?:key|secret|token)"
        r"""["'`*\\]{0,4}[ \t]{0,3}(?::=|=>|[:=])[ \t"'`*\\]{0,6}|\bbearer[ \t]{1,3})"""
        r"(?![/~.]|process\.|os\.)(?=[A-Za-z_/+.~-]{0,60}[0-9])[A-Za-z0-9_/+.~-]{16}",
        re.IGNORECASE,
    ),
    # postgres://app:hunter2@db.example.com
    re.compile(
        r"://[^\s/:@]{1,100}:(?![$<{\[*%]|(?:password|passwort|pass|pwd|secret)@)[^\s/@]{1,100}@(?!localhost|127\.)",
        re.IGNORECASE,
    ),
]

# "password: hunter2", "Passwort ist hunter2", "DB_PASSWORD=hunter2", '"pwd": "hunter2"', "<b>Password:</b> hunter2".
_PASSWORD = re.compile(
    r"(?:pass(?:word|wort|wd|phrase|code)|kennwort|pwd)"
    r"""(?P<join>["'`*\\]{0,4}[ \t]{0,3}(?::=|=>|[:=])|[ \t]{1,3}(?:is|ist|lautet)[ \t:])"""
    r"""(?P<quote>(?:[ \t"'`*\\]|</?[a-z]{1,10}>|&nbsp;){0,8})"""
    r"""(?!https?://)(?=(?P<value>[^\W_][^\s"'`<>,;(){}\[\]|&]{0,63})(?P<rest>[^\r\n]{0,12}))""",
    re.IGNORECASE,
)
# What stands there in code, in forms and in sentences about passwords.
_NO_PASSWORD = frozenset(
    "string str text varchar char bool boolean int integer number any unknown object none null nil undefined empty true "
    "false yes no on off ok n/a required optional missing invalid incorrect wrong expired changed unchanged updated "
    "reset hidden redacted masked secret token key value input data user encrypted pw here below above xxx xxxx "
    "xxxxxxxx erforderlich falsch geändert".split()
)


def has_credentials(text: str) -> bool:
    """Private keys, well-known kinds of keys, and passwords that are written as such."""
    return any(pattern.search(text) for pattern in _KEYS) or any(map(_is_password, _PASSWORD.finditer(text)))


def _is_password(found: re.Match[str]) -> bool:
    """Rather misses an odd password than finds one in every line of code, or in "password: see below"."""
    join, quote, value, rest = found.group("join", "quote", "value", "rest")
    word = value.rstrip(".:!?").lower()
    if word in _NO_PASSWORD:
        return False
    if re.search(r"[^\W\d_]", word) and re.search(r"[0-9!#$%*+?@^~]", word):
        return len(word) >= 4 and rest[:1] not in ("(", "[")  # hunter2, but not sha256(...)
    # Only letters or only digits, such as "swordfish": in code that is the name of something else.
    if not re.search(r"[:=]", join) or re.search(r"pass|pwd|hash", word) or re.fullmatch(r"[0-9]{1,3}", word):
        return False
    if re.search(r"[\"'`]", quote):
        return rest[:1] in ('"', "'", "`", "\\")
    if re.search(r"\s=$", join) or value.endswith("?"):
        return False
    return not rest.strip() or value.endswith(".") or re.match(r"</|<br|[;&]\S", rest) is not None


# Numbers --------------------------------------------------------------------------------------------------------------

# In one piece or in the groups that are printed on cards, and what may be the last digits of a long one. Not a part of
# an amount, a phone number or an IBAN.
_CARD_NUMBER = re.compile(
    r"(?<![0-9+])(?<![0-9][.,])(?<![A-Z]{2})(?<![A-Z]{2}[0-9]{2}[ \u00a0])(?="
    r"([2-6](?:[0-9]{12,18}|[0-9]{3}[ \u00a0-][0-9]{6}[ \u00a0-][0-9]{4,5}"
    r"|[0-9]{3}(?:[ \u00a0-][0-9]{4}){2}[ \u00a0-][0-9]{1,4}))(?![0-9])([ \u00a0-][0-9]{1,3}(?![0-9]))?)[0-9]"
)
# Visa, Mastercard, American Express, Diners Club, Discover, JCB, UnionPay and Maestro: how they begin, how long they are.
_CARD_KINDS = re.compile(
    r"4(?:[0-9]{12}|[0-9]{15}|[0-9]{18})"
    r"|(?:5[1-5][0-9]{2}|222[1-9]|22[3-9][0-9]|2[3-6][0-9]{2}|27[01][0-9]|2720)[0-9]{12}"
    r"|3[47][0-9]{13}|3(?:0[0-5]|[689][0-9])[0-9]{11}"
    r"|(?:6011|64[4-9][0-9]|65[0-9]{2}|35(?:2[89]|[3-8][0-9]))[0-9]{12}(?:[0-9]{3})?"
    r"|62[0-9]{14,17}|(?:5018|5020|5038|5893|6304|6759|676[1-3])[0-9]{9,15}"
)
_DOUBLED = str.maketrans("0123456789", "0246813579")  # 2 times 7 is 14, and 1 and 4 make 5


def has_payment_card(text: str) -> bool:
    numbers = map(re.Match.groups, _CARD_NUMBER.finditer(text))
    return any(_is_card(number) or (more and _is_card(number + more)) for number, more in numbers)


def _is_card(number: str) -> bool:
    digits = re.sub(r"[^0-9]", "", number)
    if not _CARD_KINDS.fullmatch(digits):
        return False
    # The check by Luhn: every second digit from the right counts twice, and the sum ends in 0.
    return sum(map(int, digits[-1::-2] + digits[-2::-2].translate(_DOUBLED))) % 10 == 0


_IBAN = re.compile(r"(?<![A-Za-z0-9])(?=([A-Za-z]{2}[0-9]{2}(?:[ \u00a0]?[A-Za-z0-9]){11,30}))[A-Za-z]{2}[0-9]{2}")
# How long an IBAN of each country is.
_IBAN_LENGTHS = {
    entry[:2]: int(entry[2:])
    for entry in (
        "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 "
        "ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 "
        "LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 "
        "PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 "
        "YE30"
    ).split()
}


def has_iban(text: str) -> bool:
    return any(_is_iban(found[1].upper()) for found in _IBAN.finditer(text))


def _is_iban(text: str) -> bool:
    """`text` begins like one. More can follow behind it, after a space."""
    length, number = _IBAN_LENGTHS.get(text[:2], 0), ""
    for group in re.split(r"[ \u00a0]", text):
        if len(number) < length:
            number += group
    # The check by ISO 13616: the first four characters go to the end, letters become numbers, and 1 remains.
    return len(number) == length > 0 and int("".join(str(int(one, 36)) for one in number[4:] + number[:4])) % 97 == 1


# 123-45-6789, without the ranges that nobody has.
_US_SOCIAL_SECURITY_NUMBER = re.compile(
    r"(?<![0-9])(?<![0-9]-)(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9]|-[0-9])"
)


def has_us_social_security_number(text: str) -> bool:
    return _US_SOCIAL_SECURITY_NUMBER.search(text) is not None
