// Original, local 24-pixel pictograms. No title artwork or remote lookups.
const race = `
<path fill="#484668" d="M0 0h24v24H0z"/><path fill="#ff7758" d="M0 0h24v12H0z"/>
<path fill="#ffb060" d="M0 7h24v6H0z"/><path fill="#ffe097" d="M0 10h24v3H0z"/>
<path fill="#38314a" d="M0 11h2V9h2V7h4v4h6V8h3V6h3v3h4v5H0z"/>
<path fill="#211e2a" d="M10 13h4v1h2v2h2v2h2v2h2v2h2v2H0v-2h2v-2h2v-2h2v-2h2v-2h2z"/>
<path stroke="#ff6551" stroke-width="2" d="m0 24 10-10m14 10L14 14"/>
<path fill="#fff6da" d="M12 14h1v1h-1zm-1 2h2v2h-2zm0 4h2v4h-2zM3 2h1v12H3zM4 2h12v6H4z"/>
<path fill="#201e28" d="M4 2h2v2H4zm4 0h2v2H8zm4 0h2v2h-2zM6 4h2v2H6zm4 0h2v2h-2zm4 0h2v2h-2zM4 6h2v2H4zm4 0h2v2H8zm4 0h2v2h-2z"/>`;
const island = `
<path fill="#81cece" d="M0 0h24v24H0z"/><path fill="#fff2c7" d="M1 6h2V4h4v2h2v1H1zm14-2h1V2h4v2h3v2h-8z"/>
<path fill="#208e98" d="M0 14h24v10H0z"/><path fill="#8ce0c8" d="M0 16h4v1H0zm19 3h5v1h-5zM5 21h7v1H5z"/>
<path fill="#ffcf80" d="M4 18h2v-2h3v-1h7v1h3v2h1v1H4z"/><path fill="#704439" d="M10 11h3v6h-3z"/>
<path fill="#17613e" d="M6 12V8h2V6h2V4h4v2h2v2h2v4h-2v2H8v-2z"/>
<path fill="#64ad4e" d="M6 11V8h2V6h2V4h4v2h2v2h-2v3h-4v1H7v-1z"/><path fill="#c8d966" d="M8 7h2V5h3v2h-2v2H8z"/>
<path fill="#ff6740" d="M8 10h2v2H8zm5-3h2v2h-2z"/>`;
const gem = `
<path fill="#21203b" d="M0 0h24v24H0z"/><path fill="currentColor" opacity=".3" d="M0 0h24v7h-5v6h-5v6H8v5H0z"/>
<path fill="currentColor" d="M3 10V8h3V6h12v2h3v4h-2v2h-2v2h-2v2h-2v2h-2v-2H9v-2H7v-2H5v-2H3z"/>
<path fill="#171626" opacity=".48" d="M3 10h6v2h1v3h1v3h2v-3h1v-3h1v-2h6v2h-2v2h-2v2h-2v2h-2v2h-2v-2H9v-2H7v-2H5v-2H3z"/>
<path fill="#fff" opacity=".68" d="M6 6h5v2H9v2H3V8h3zm7 0h2v2h2v2h-2V8h-2z"/>
<path fill="#fff4d4" d="M19 1h1v2h2v1h-2v2h-1V4h-2V3h2zM4 16h1v1h1v1H5v1H4v-1H3v-1h1zM2 4h1v1H2z"/>`;
const sunset = `
<path fill="#c24636" d="M0 0h24v24H0z"/><path fill="#f48249" d="M0 5h24v16H0z"/><path fill="#ffbd59" d="M0 11h24v12H0z"/>
<path fill="#ffe395" d="M7 8h1V6h2V5h4v1h2v2h1v5h-1v2H8v-2H7z"/>
<path fill="#884137" d="M0 16h6v-4h2v3h3v-2h3v4h3V9h2v4h3V9h2v15H0z"/>
<path fill="#211c2d" d="M0 12h2V9h1V6h1v3h1v8h2v-2h2v5h4v-2h3v-2h3v-5h3v3h2v10H0z"/>
<path fill="#f68a45" d="M2 14h1v2H2zm12 6h1v1h-1zm3-3h1v2h-1zm4-1h1v1h-1z"/>`;
const shield = `
<path fill="#233553" d="M0 0h24v24H0z"/><path fill="#345583" d="M0 0h18v3h-3v3h-3v3H9v3H6v3H3v3H0z"/>
<path fill="#f4deb0" d="M4 4h16v10h-2v2h-2v2h-2v2h-4v-2H8v-2H6v-2H4z"/>
<path fill="currentColor" d="M6 6h12v7h-2v2h-2v2h-4v-2H8v-2H6z"/>
<path fill="#202b4c" opacity=".5" d="M12 6h6v7h-2v2h-2v2h-2z"/>
<path fill="#fffdd7" d="M11 7h2v3h2v2h-2v3h-2v-3H9v-2h2z"/>`;
const bolt = `
<path fill="#7f3923" d="M0 0h24v24H0z"/><path fill="#c76032" d="M0 0h24v4h-4v4h-4v4h-4v4H8v4H4v4H0z"/>
<path fill="#ffd459" d="M12 2h5v3h-2v3h-2v2h6v2h-2v2h-2v2h-2v2h-2v2H9v2H7v-3h1v-3h2v-3H5v-3h2V8h2V6h2V4h1z"/>
<path fill="#fff8c4" d="M12 2h3v2h-2v3h-2v2H9v2H7V9h2V7h1V5h2zM4 4h2v2H4zm14 14h2v2h-2z"/>`;
const cartridge = `
<path fill="#26272d" d="M0 0h24v24H0z"/><path fill="currentColor" d="M5 3h12v2h2v16H5z"/>
<path fill="#1c1d21" d="M7 6h10v8H7zm1 12h8v3H8z"/>
<path fill="currentColor" d="M9 8h1v1h1v1h-1v1H9v-1H8V9h1zm5 2h1v1h-1zm1-2h1v1h-1z"/>
<path fill="#ffd897" d="M9 19h1v2H9zm2 0h1v2h-1zm2 0h1v2h-1z"/>`;
const ink = ['#db9969','#a28af9','#6ec4a2','#de7399','#7bb5ee'];
export function gameArt(name, id) {
    const seed = Array.from(id || name).reduce((n,c) => (n*31+c.charCodeAt(0))%97, 1);
    let picture = cartridge, color = ink[seed % ink.length];
    if (/mariokart|卡丁车/.test(name)) picture = race;
    else if (/animalcrossing|动物森友/.test(name)) picture = island;
    else if (/dyinglight|光芒/.test(name)) picture = sunset;
    else if (/sword|shield|宝可梦剑|宝可梦盾/.test(name)) {
        picture = shield;
        color = /shield|盾/.test(name) ? '#f87e90' : '#83d5fa';
    }
    else if (/pikachu|eevee|皮卡丘|伊布/.test(name)) picture = bolt;
    else if (/pokemon|宝可梦/.test(name)) {
        picture = gem;
        color = /scarlet|ruby|pearl|shield|朱|珍珠|盾/.test(name) ? '#f26f70' :
                /diamond|钻石/.test(name) ? '#64c6fe' : /arceus|阿尔宙斯/.test(name)?'#efd28b':'#b494ff';
    }
    return `<span class="rc-game-art" aria-hidden="true"><svg width="100%" height="100%" viewBox="0 0 24 24" color="${color}" shape-rendering="crispEdges">${picture}</svg></span>`;
}
