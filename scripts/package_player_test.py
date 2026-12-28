#!/usr/bin/env python3
"""Exercise player ZIP packaging in a temporary fixture without Switch hardware."""
import importlib.util
import pathlib
import re
import shutil
import struct
import tempfile
import unicodedata
import zipfile

PROJECT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('package_player', PROJECT / 'scripts/package.py')
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


def fix_text(text):
    if any(c in text for c in 'âÃÂ'):
        try:
            return text.encode('latin1').decode('utf-8')
        except (UnicodeEncodeError, UnicodeDecodeError):
            pass
    return text


def key(text):
    text = fix_text(text).replace('™', '').replace('®', '').replace('©', '')
    text = unicodedata.normalize('NFKD', text).casefold()
    return ''.join(c for c in text if c.isalnum() and not unicodedata.combining(c))


def put(root, name, data):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)


def exefs():
    names = b'main\0main.npdm\0'
    return (b'PFS0' + struct.pack('<III', 2, len(names), 0) +
            struct.pack('<QQII', 0, 4, 0, 0) + struct.pack('<QQII', 4, 4, 5, 0) +
            names + b'NSO0META')


def main():
    game_text = (PROJECT / 'compatibility/PLAYER-GAMES.txt').read_text(encoding='utf-8')
    listed = {}
    header, entries = game_text.split('Candidate titles: ', 1)
    total, rows = entries.strip().split('\n', 1)
    sources = set(re.findall(r'^([A-Z])  .+\n +https://\S+', header, re.MULTILINE))
    assert sources == {'E', 'O', 'X', 'S'}
    for line in rows.strip().splitlines():
        match = re.fullmatch(r'(.+)  \[([A-Z](?:/[A-Z])*)\]', line)
        assert match, f'bad candidate row: {line}'
        title, origins = match.groups()
        assert key(title) and key(title) not in listed, f'duplicate candidate: {title}'
        assert not re.search(r'\b(?:nintendo\s*)?switch\s*2\b', title, re.I)
        labels = origins.split('/')
        assert set(labels) <= sources and len(labels) == len(set(labels)), line
        listed[key(title)] = set(labels)
    assert int(total) == len(listed)
    assert all(key(name) not in listed for name in ('Operation: Tango', 'Stumble Guys', 'Sword Art Online Fractured Daydream'))
    examples = ('Dying Light: Platinum Edition', 'Mario Kart 8 Deluxe', 'Monster Hunter Rise',
                'Monster Hunter Generations Ultimate', 'Animal Crossing: New Horizons', 'Super Smash Bros. Ultimate',
                'Stardew Valley', "Luigi's Mansion 3", 'Overcooked! 2', 'Diablo III: Eternal Collection',
                'Mario Party Superstars', 'Kirby Fighters 2', 'Pokémon Scarlet', 'Pokémon Violet',
                'Borderlands 2: Game of the Year Edition', 'Dragon Ball FighterZ')
    more_titles = (
                'Pokémon Sword', 'Pokémon Shield', 'Pokémon Legends: Arceus',
                'Pokémon Brilliant Diamond', 'Pokémon Shining Pearl', 'Pokémon Legends: Z-A',
                'Pokémon FireRed Version', 'Pokémon LeafGreen Version', 'It Takes Two')
    for name in examples + more_titles:
        assert key(name) in listed

    with tempfile.TemporaryDirectory(prefix='switch-player-package-') as td:
        fixture = pathlib.Path(td)
        package.ROOT = fixture
        package.SD_ROOT = fixture / 'console/out/sd'
        for name in ('LICENSE', 'common/relay_profile.h', 'console/Atmosphere-libs/LICENSE', 'docs/PLAYER-README.txt',
                     'compatibility/PLAYER-GAMES.txt', 'compatibility/title-catalog/LICENSE.titledb'):
            put(fixture, name, (PROJECT / name).read_bytes())
        shutil.copytree(PROJECT / 'third_party', fixture / 'third_party')
        module = 'console/out/sd/atmosphere/contents/4200000000000010/'
        put(fixture, module + 'exefs.nsp', exefs())
        put(fixture, module + 'flags/boot2.flag', b'')
        put(fixture, module + 'toolbox.json', b'{}')
        nro = bytearray(0x80); nro[0x10:0x14] = b'NRO0'; struct.pack_into('<I', nro, 0x18, len(nro))
        address = '203.0.113.10'
        community = package.optional_profile('COMMUNITY')[0].encode('ascii') + b'\0'
        put(fixture, 'app/lanywhere.nro', nro + address.encode('ascii') + b'\0' + community)
        overlay_path = 'switch/.overlays/lanywhere.ovl'
        put(fixture, 'console/out/sd/' + overlay_path, nro)
        put(fixture, 'console/ldn_mitm/ldn_mitm.elf', b'test\0' + address.encode('ascii') + b'\0' + community)
        entries = package.package_files('fixture', None, 11460, (address, 11460))
        assert len(entries) == 24, f'expected 24 files, found {len(entries)}'
        assert entries['switch/.overlays/RoomCircuit.ovl'] == nro
        assert entries['switch/RoomCircuit/RoomCircuit.nro'] == nro + address.encode('ascii') + b'\0' + community
        assert 'README.txt' in entries and 'GAMES.txt' in entries
        assert 'switch/RoomCircuit/config.ini' not in entries
        assert 'config/RoomCircuit/config.ini' not in entries
        custom = package.package_files('fixture', '203.0.113.10', 11460, None)
        assert custom['config/RoomCircuit/config.ini'] == b'server=203.0.113.10\nport=11460\npublic=1\n'
        assert 'switch/RoomCircuit/config.ini' not in custom
        assert all(not name.startswith('/') and '..' not in pathlib.PurePosixPath(name).parts for name in entries)
        guide = entries['README.txt'].decode('utf-8')
        assert '@CONNECTION_' not in guide and '无需输入地址或端口' in guide
        assert 'do not delete or replace the whole existing atmosphere folder' in guide
        assert 'follows the system language' in guide and '语言跟随系统' in guide
        assert '按 RS 切换中英文' not in guide and 'RS to change language' not in guide
        phone_steps = (
            ('右摇杆（RS）', '开始配对', '六位数字', '确认绑定', '发送到 Switch', '查看房间', '选择房间', '本地无线'),
            ('right stick (RS)', 'Start pairing', 'six digits', 'Link phone', 'Send to Switch',
             'Review room', 'Select room', 'Local Wireless'),
        )
        sections = guide.split('\nEnglish\n')
        assert len(sections) == len(phone_steps)
        for section, steps in zip(sections, phone_steps):
            assert 'https://49.233.147.207/' in section
            position = 0
            for step in steps:
                position = section.index(step, position) + len(step)
        assert 'Community · LANywhere' in guide and '社区 · LANywhere' in guide
        assert all(name in guide for name in examples)
        assert entries['GAMES.txt'].decode('utf-8') == game_text
        archive = fixture / 'result/player.zip'
        package.write_zip(archive, entries)
        with zipfile.ZipFile(archive) as z:
            assert z.testzip() is None and set(z.namelist()) == set(entries)
            assert z.read('README.txt') == entries['README.txt']
            assert z.read('GAMES.txt') == entries['GAMES.txt']
            assert z.read('switch/.overlays/RoomCircuit.ovl') == nro

        profile = fixture / 'common/relay_profile.h'
        europe = b'45.132.15.1\0'
        profile.write_text(profile.read_text().replace('RELAY_PROFILE_EU_IPV4 ""',
                                                       'RELAY_PROFILE_EU_IPV4 "45.132.15.1"'))
        try:
            package.package_files('fixture', None, 11460, (address, 11460))
        except ValueError as error:
            assert 'Europe relay profile' in str(error)
        else:
            raise AssertionError('A configured profile accepted binaries without the Europe endpoint')
        put(fixture, 'app/lanywhere.nro', nro + address.encode('ascii') + b'\0' + europe + community)
        put(fixture, 'console/ldn_mitm/ldn_mitm.elf', address.encode('ascii') + b'\0' + europe + community)
        assert set(package.package_files('fixture', None, 11460, (address, 11460))) == set(entries)
    print(f'Player package: 24 files including the overlay and catalog license, preserved config, CRC verified; {len(listed)} candidate titles')


if __name__ == '__main__':
    main()
