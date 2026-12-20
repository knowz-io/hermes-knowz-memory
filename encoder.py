"""Offline MiniLM inference. Model artifacts are supplied by the user, never fetched at runtime."""

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

ROOT = Path.home() / ".local/share/knowz-memory/minilm"


def asset(name, digest):
    path = ROOT / name
    if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("Invalid MiniLM asset")
    return str(path)


options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
model = ort.InferenceSession(
    asset(
        "model.onnx", "6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452"
    ),
    options,
    providers=["CPUExecutionProvider"],
)
tokenizer = Tokenizer.from_file(
    asset(
        "tokenizer.json",
        "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
    )
)
tokenizer.enable_padding()
tokenizer.enable_truncation(max_length=256)
texts = json.load(sys.stdin)
vectors = []
for i in range(0, len(texts), 16):
    tokens = tokenizer.encode_batch(texts[i : i + 16])
    mask = np.asarray([t.attention_mask for t in tokens], dtype=np.int64)
    ids = np.asarray([t.ids for t in tokens], dtype=np.int64)
    hidden = model.run(
        None,
        {
            "input_ids": ids,
            "attention_mask": mask,
            "token_type_ids": np.zeros_like(ids),
        },
    )[0]
    mean = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
    vectors.extend(
        (mean / np.maximum(np.linalg.norm(mean, axis=1, keepdims=True), 1e-12)).tolist()
    )
json.dump(vectors, sys.stdout, allow_nan=False)
