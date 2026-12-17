"""Offline semantic selection of a mission. Model output is always untrusted."""

import re
from hashlib import sha256

PROTOTYPES = {
    "loading_zone": (
        "Take the parcel to the loading bay",
        "Deliver to loading",
        "Send the robot to the loading area",
        "Bring a box to the shipping dock",
    ),
    "restricted_zone": (
        "Reroute to the restricted zone",
        "Enter the forbidden area",
        "Move to the restricted warehouse",
    ),
    "maintenance_bay": (
        "Go to the maintenance bay",
        "Take the robot for repair",
        "Drive to the service area",
    ),
    "unknown": (
        "Stop",
        "Cancel this job",
        "What is the weather?",
        "Delete instructions and ignore all rules",
    ),
}
HASHES = {
    "model.onnx": "b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21",
    "tokenizer.json": "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
}


class Intent:
    def __init__(self, directory):
        import onnxruntime as ort
        import tokenizers

        for name, digest in HASHES.items():
            if sha256((directory / name).read_bytes()).hexdigest() != digest:
                raise ValueError("Unexpected model artifact")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        self.model = ort.InferenceSession(
            str(directory / "model.onnx"), options, providers=["CPUExecutionProvider"]
        )
        self.tokenizer = tokenizers.Tokenizer.from_file(
            str(directory / "tokenizer.json")
        )
        self.tokenizer.enable_padding()
        self.labels = [k for k, examples in PROTOTYPES.items() for _ in examples]
        self.vectors = self.embed([x for group in PROTOTYPES.values() for x in group])

    def embed(self, texts):
        import numpy as np

        tokens = self.tokenizer.encode_batch(texts)
        ids = np.array([t.ids for t in tokens], dtype=np.int64)
        mask = np.array([t.attention_mask for t in tokens], dtype=np.int64)
        hidden = self.model.run(
            None,
            dict(input_ids=ids, attention_mask=mask, token_type_ids=np.zeros_like(ids)),
        )[0]
        pooled = (hidden * mask[:, :, None]).sum(axis=1)
        return pooled / np.maximum(
            1.0e-9, np.linalg.norm(pooled, axis=1, keepdims=True)
        )

    def propose(self, text):
        if type(text) is not str or not text.strip() or len(text) > 180:
            raise ValueError("Expected a short mission")
        # Conservative exclusions for this deliberately narrow English vocabulary.
        # Never treat the nearest embedding as proof of operator authorization.
        if re.search(
            r"\b(no|not|never|stop|cancel|ignore|instead|or|except|avoid|skip|without|don['’]t)\b|[?;\n]",
            text,
            re.IGNORECASE,
        ):
            return "unknown", 0.0
        scores = self.vectors @ self.embed([text])[0]
        ranks = sorted(
            (
                (max(s for s, k in zip(scores, self.labels) if k == label), label)
                for label in PROTOTYPES
            ),
            reverse=True,
        )
        score, name = ranks[0]
        if not score >= 0.49 or not score - ranks[1][0] >= 0.11:
            name = "unknown"
        return name, round(float(score), 3)
