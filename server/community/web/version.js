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

// Each listed Splatoon 3 update requires matching versions for Local Wireless.
const splatoon3Updates = new Set([
    '1.0.0', '1.1.0', '1.1.1', '1.1.2', '1.2.0', '1.2.1', '2.0.0', '2.0.1', '2.1.0',
    '2.1.1', '3.0.0', '3.0.1', '3.1.0', '3.1.1', '4.0.0', '4.0.1', '4.0.2', '4.1.0',
    '5.0.0', '5.0.1', '5.1.0', '5.2.0', '6.0.0', '6.0.1', '6.0.2', '6.1.0', '7.0.0',
    '7.1.0', '7.2.0', '8.0.0', '8.1.0', '9.0.0', '9.1.0', '9.2.0', '9.3.0', '10.0.0',
    '10.0.1', '10.1.0', '11.0.0', '11.0.1', '11.1.0', '11.2.0', '11.3.0', '12.0.0', '12.0.1',
].map(packed));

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
        return splatoon3Updates.has(a) && splatoon3Updates.has(b);
    case '010028600ebda000':
        return newer === packed('1.2.2') && older === packed('1.0.0');
    case '01007960049a0000':
        return newer === packed('1.2.0') && older === packed('1.0.0');
    default:
        return false;
    }
}
