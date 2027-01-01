#!/usr/bin/env python3
"""Rewrites the two strings a test build changes: the package and the label.

Called by scripts/build_apk.sh. Keeping it in a file rather than an inline
heredoc means the build script stays readable and this can be tested on its own.
"""
import re
import sys


def main(argv):
    if len(argv) < 2:
        raise SystemExit('usage: relabel.py manifest <path> <old-id> <new-id> | relabel.py label <strings.xml> <label>')
    mode = argv[1]
    if mode == 'manifest':
        if len(argv) != 5:
            raise SystemExit('usage: relabel.py manifest <path> <old-id> <new-id>')
        path, old, new = argv[2], argv[3], argv[4]
        text = open(path, encoding='utf-8').read()
        needle = 'package="%s"' % old
        if needle not in text:
            raise SystemExit('manifest package attribute %r not found in %s' % (needle, path))
        open(path, 'w', encoding='utf-8').write(text.replace(needle, 'package="%s"' % new, 1))
        return 0
    if mode == 'label':
        if len(argv) != 4:
            raise SystemExit('usage: relabel.py label <strings.xml> <label>')
        path, label = argv[2], argv[3]
        text = open(path, encoding='utf-8').read()
        escaped = label.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
        new_text, count = re.subn(r'<string name="app_name">.*?</string>',
                                  '<string name="app_name">%s</string>' % escaped,
                                  text, count=1, flags=re.S)
        if count != 1:
            raise SystemExit('app_name not found in %s' % path)
        open(path, 'w', encoding='utf-8').write(new_text)
        return 0
    if mode == 'version':
        if len(argv) != 5:
            raise SystemExit('usage: relabel.py version <manifest> <versionCode> <versionName>')
        path, code, name = argv[2], argv[3], argv[4]
        text = open(path, encoding='utf-8').read()
        # aapt2 link only fills these in when the manifest leaves them out, so a
        # manifest that pins them wins over --version-code. Rewrite it here.
        new_code, n1 = re.subn(r'android:versionCode="[^"]*"', 'android:versionCode="%s"' % code, text, count=1)
        new_name, n2 = re.subn(r'android:versionName="[^"]*"', 'android:versionName="%s"' % name, new_code, count=1)
        if n1 != 1 or n2 != 1:
            raise SystemExit('versionCode/versionName not found in %s' % path)
        open(path, 'w', encoding='utf-8').write(new_name)
        return 0
    raise SystemExit('unknown mode %r' % mode)


if __name__ == '__main__':
    sys.exit(main(sys.argv))
