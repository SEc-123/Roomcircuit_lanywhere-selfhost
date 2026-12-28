// Keep admission hints in sync with common/game_update_compatibility.h.
// Unknown version pairs stay visible. Final compatibility is decided on Switch.
export function canonical(value) {
    if (typeof value !== 'string' || value.length > 15 || !/^v?\d+\.\d+\.\d+$/i.test(value)) return '';
    const parts = value.replace(/^v/i,'').split('.').map(Number);
    if (!parts.some(Boolean) || parts.some(n => n > 1023)) return '';
    return parts.join('.');
}

export function packed(value) {
    const version = canonical(value);
    return version ? version.split('.').reduce((bits, n) => (bits << 10) | Number(n), 0) : 0;
}

export function incompatible(app, host, local) {
    const a = packed(host), b = packed(local);
    if (!a || !b || a === b) return false;
    const newer = Math.max(a,b), older = Math.min(a,b);
    switch (String(app).toLowerCase()) {
    case '0100152000022000':
        return newer === packed('4.0.1') || (newer === packed('1.4.0') && older <= packed('1.2.1'));
    case '01006a800016e000':
    case '0100000011d90000':
    case '010018e011d92000':
    case '01001f5010dfa000':
    case '0100f43008c44000':
    case '0100a3d008c5c000':
    case '01008f6008c5e000':
        return true;
    case '0100c2500fc20000':
        return newer === packed('3.1.0') || newer === packed('6.0.0');
    case '010028600ebda000':
        return newer === packed('1.2.2') && older === packed('1.0.0');
    case '01007960049a0000':
        return newer === packed('1.2.0') && older === packed('1.0.0');
    default:
        return false;
    }
}
