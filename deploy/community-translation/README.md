# Local community chat translation

Translate English and Simplified Chinese on the community server. The service accepts plain text up to 500 Unicode code points on IPv4 loopback only. No chat data goes to a translation provider. It keeps one direction in memory at a time and unloads the model after 30 idle seconds.

Automatic selection uses writing systems. It treats Han characters as Chinese and assumes Latin text is English. Other Latin-script languages, mixed messages, slang and names can produce inaccurate translations. Keep the original message available.

## Install

1. Use an x86-64 Linux host with glibc 2.28 or later, AVX2, systemd and CPython 3.11 at `/usr/bin/python3`. Allow about 350 MiB of disk space for the installed bundle. The service has a 256 MiB systemd memory limit.
2. Run the following from this directory on a computer with Python 3 and internet access. The script downloads pinned models, license files and Python wheels, verifies their SHA-256 hashes, and builds a new directory. Add `--offline` to reuse a populated cache. No global packages or pip are needed.

   ```sh
   python3 prepare.py --cache /tmp/roomcircuit-model-cache --output /tmp/roomcircuit-translation
   ```

3. Copy the resulting directory to `/opt/roomcircuit-translation` on the server. Ensure its files are readable by the systemd service. Then run as root.

   ```sh
   install -m 0644 /opt/roomcircuit-translation/roomcircuit-translation.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now roomcircuit-translation.service
   /usr/bin/python3 -ISB /opt/roomcircuit-translation/check.py
   ```

4. When the check prints English and Chinese translations, set `ROOMCIRCUIT_TRANSLATE_URL=http://127.0.0.1:5108/translate` in the community service environment. Restart the community service. No API key is required. Keep the translation port private.

## Interface

`GET /health` checks service readiness. The installation check also translates sample messages in both directions. `POST /translate` accepts the text subset of the LibreTranslate JSON interface.

```json
{"q":"Where is the red bicycle?","source":"auto","target":"zh","format":"text"}
```

The response includes `translatedText` and `detectedLanguage.language`. Specify `en` or `zh` as the source to override automatic selection. The target must be `en` or `zh`. Same-language requests return the original. The service rejects unsupported input or incomplete inference so the caller can retain the original.

## Model and runtime credits

The English–Chinese and Chinese–English [Argos Translate 1.9 packages](https://github.com/argosopentech/argospm-index/blob/main/index.json) contain models derived from [OPUS-MT by Jörg Tiedemann and Santhosh Thottingal (2020)](https://aclanthology.org/2020.eamt-1.61/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The bundle keeps each package’s original README and inference files unchanged, omitting the unused Stanza files. Argos packaging is credited to Argos Open Technologies.

[OpenNMT CTranslate2](https://github.com/OpenNMT/CTranslate2) uses the MIT license. [SentencePiece](https://github.com/google/sentencepiece) uses Apache 2.0. The installer includes these license texts and the notices supplied in the NumPy and PyYAML wheels. See `assets.json` for the exact sources, versions and digests.
