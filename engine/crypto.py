# -*- coding: utf-8 -*-
"""通用信封解密（本机端）—— 与 engine/crypto.js 的 seal 对应。

信封格式 v1：{ v:1, alg:"RSA-OAEP-256+A256GCM", kid, iv, key, data, id, at }。
本模块只做「私钥 + 信封 → 明文」，不含任何远程拉取 / 客户名逻辑。

用法（模块）：
    from crypto import load_private_key, decrypt_envelope
    record = decrypt_envelope(envelope_dict, load_private_key("private.pem"))

用法（CLI，解密单个 .enc 文件）：
    python engine/crypto.py --key private.pem --in record.enc [--out plain.json]
"""
from __future__ import annotations

import argparse
import base64
import json
import sys
from typing import Any, Dict

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ENVELOPE_VERSION = 1
ALG_LABEL = "RSA-OAEP-256+A256GCM"


def load_private_key(path: str):
    """读取 PEM 私钥（无口令）。"""
    with open(path, "rb") as handle:
        return serialization.load_pem_private_key(handle.read(), password=None)


def decrypt_envelope(envelope: Dict[str, Any], private_key) -> Dict[str, Any]:
    """解开一条信封，返回明文记录。校验 v1 与算法标签。"""
    if envelope.get("v") != ENVELOPE_VERSION:
        raise ValueError("未知信封版本：%r" % envelope.get("v"))
    if envelope.get("alg") != ALG_LABEL:
        raise ValueError("不支持的算法：%r" % envelope.get("alg"))
    wrapped = base64.b64decode(envelope["key"])
    iv = base64.b64decode(envelope["iv"])
    data = base64.b64decode(envelope["data"])
    aes_key = private_key.decrypt(
        wrapped,
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    plain = AESGCM(aes_key).decrypt(iv, data, None)
    return json.loads(plain.decode("utf-8"))


def decrypt_file(enc_path: str, private_key) -> Dict[str, Any]:
    """读取一个 .enc（JSON 信封文件）并解密。"""
    with open(enc_path, "r", encoding="utf-8") as handle:
        envelope = json.load(handle)
    return decrypt_envelope(envelope, private_key)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="解密单条信封文件（v1）")
    parser.add_argument("--key", required=True, help="PEM 私钥路径")
    parser.add_argument("--in", dest="enc_path", required=True, help=".enc 信封文件路径")
    parser.add_argument("--out", help="明文 JSON 输出路径（省略则打印到 stdout）")
    args = parser.parse_args(argv)

    private_key = load_private_key(args.key)
    record = decrypt_file(args.enc_path, private_key)
    text = json.dumps(record, ensure_ascii=False, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
        print("[OK] 已解密：%s" % args.out)
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
