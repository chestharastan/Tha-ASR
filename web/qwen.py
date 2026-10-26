"""Qwen3-ASR models (e.g. seanghay/Qwen3-ASR-0.6B-Khmer) next to the Whisper ones, with the same calls.

The qwen-asr package (installed with --no-deps) holds the model code. Its own top-level import also loads a forced
aligner for word timestamps, which needs Japanese/Korean text tools (and pins older accelerate/pillow): here the
timestamps come from the voice detector, so only the model code and the output parser are loaded, without it.

Qwen3-ASR is a speech LLM: an audio encoder in front of a chat model that answers "language Khmer<asr_text>...".
Forcing the language in the prompt makes it answer with the text only.
"""
import importlib.util
import sys
import types

import torch

LANG = {"auto": "Khmer", "km": "Khmer", "en": "English"}  # the Khmer fine-tune is asked for Khmer even on "auto"


def _load_package():
    if "qwen_asr" not in sys.modules:
        spec = importlib.util.find_spec("qwen_asr")
        if spec is None:
            raise RuntimeError("Qwen3-ASR needs its model code: uv pip install --no-deps qwen-asr==0.0.6")
        pkg = types.ModuleType("qwen_asr")  # the package without its __init__ (see the module docstring)
        pkg.__path__ = list(spec.submodule_search_locations)
        sys.modules["qwen_asr"] = pkg
    from qwen_asr.core.transformers_backend import Qwen3ASRConfig, Qwen3ASRForConditionalGeneration, Qwen3ASRProcessor
    from transformers import AutoConfig, AutoModel, AutoProcessor
    try:
        AutoConfig.register("qwen3_asr", Qwen3ASRConfig)
        AutoModel.register(Qwen3ASRConfig, Qwen3ASRForConditionalGeneration)
        AutoProcessor.register(Qwen3ASRConfig, Qwen3ASRProcessor)
    except ValueError:  # registered already
        pass
    return AutoModel, AutoProcessor


def load(path, dtype, device):
    AutoModel, AutoProcessor = _load_package()
    model = AutoModel.from_pretrained(path, dtype=dtype).to(device).eval()
    proc = AutoProcessor.from_pretrained(path, fix_mistral_regex=True)
    return proc, model


def prompts(proc, n, language):
    msgs = [{"role": "system", "content": ""}, {"role": "user", "content": [{"type": "audio", "audio": ""}]}]
    base = proc.apply_chat_template(msgs, add_generation_prompt=True, tokenize=False)
    return [base + f"language {LANG.get(language, 'Khmer')}<asr_text>"] * n


def clean(text):
    from qwen_asr.inference.utils import detect_and_fix_repetitions
    return detect_and_fix_repetitions(text.strip()).strip()


@torch.inference_mode()
def generate(proc, model, wavs, language, criteria=None, max_new_tokens=440):
    """wavs: 16 kHz float32 arrays -> (texts, languages). criteria(prompt_tokens): optional stopping criteria, made
    once the prompt is known (the audio is part of it, so it is long and differs per clip length)."""
    inputs = proc(text=prompts(proc, len(wavs), language), audio=list(wavs), return_tensors="pt", padding=True)
    inputs = inputs.to(model.device).to(model.dtype)
    halt = criteria(inputs["input_ids"].shape[1]) if criteria else None
    out = model.generate(**inputs, max_new_tokens=max_new_tokens, stopping_criteria=halt,
                         pad_token_id=proc.tokenizer.pad_token_id or proc.tokenizer.eos_token_id)
    ids = out.sequences if hasattr(out, "sequences") else out
    n = inputs["input_ids"].shape[1]
    texts = proc.batch_decode(ids[:, n:], skip_special_tokens=True, clean_up_tokenization_spaces=False)
    lang = "en" if language == "en" else "km"
    return [clean(t) for t in texts], [lang] * len(texts)

