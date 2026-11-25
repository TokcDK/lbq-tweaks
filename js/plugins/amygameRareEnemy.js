//=============================================================================
// amygameRareEnemy.js
//=============================================================================
/*:
 * @plugindesc 戦闘開始時に通常エネミーを R/SR/SSR/UR/LR の希少個体へ昇格させます。
 * @author amyGame
 *
 * @help
 * ============================================================================
 * Dynamic rare enemies
 * ============================================================================
 * A common enemy can be promoted to one of five rarity ranks while the battle is
 * being built. The roll runs once per enemy inside Game_Troop#setup: every troop
 * member already exists there, but Scene_Battle and all Sprite_Enemy objects are
 * created later, so the name and the stats are final before the enemy appears.
 *
 *   Rank  HP    Atk/Mat  Agi    Def     Dmg taken  Exp/Gold  Effects
 *   R     x2    x1.10    x1.05  x1.10   x0.95      x1.3      1 R effect
 *   SR    x4    x1.20    x1.10  x1.20   x0.88      x1.6      + 10% chance of one R effect
 *   SSR   x8    x1.32    x1.15  x1.35   x0.80      x2.2      + 10% chance of every lower rank
 *   UR    x16   x1.45    x1.20  x1.55   x0.72      x3.0      ditto
 *   LR    x32   x1.60    x1.28  x1.80   x0.65      x4.0      ditto
 *
 * Atk/Mat is a guaranteed offensive floor as well as a defensive one: a rare
 * enemy that only soaks damage is a delay rather than a fight, and LR is only
 * 8/1869 = 0.43% per enemy, so meeting one has to matter. mat doubles as magic
 * defence, because $attack1 cases 2/14 defend with b.mat. Agi only decides turn
 * order (YEP_X_BattleSysCTB and STB are both disabled here), so it means
 * "strikes before the party can heal", not extra turns.
 *
 * Def and the damage-taken multiplier are the defensive floor, separate from the
 * random effect: HP alone is not endurance. The damage formula is subtractive
 * ((a.atk*2 - b.def) * level), so def can only be raised until the party's
 * weakest attack stops landing, and the rest of the reduction has to come from
 * pdr/mdr, which the engine applies after the formula.
 *
 * The def floor is measured against the party that is actually fighting, not a
 * fixed multiplier: +800 def is ~6% of a level-99 UR carry's hit and the whole
 * hit for a level-40 R member. Without that clamp the same LR enemy went from
 * 50 to 115 times a normal enemy's duration as the party got weaker, which is a
 * wall rather than a challenge. With it the ratio stays 50-58x for any party
 * that can hurt the enemy at all (see .workbuddy-ai/tmp/balance_rare_enemy.cjs).
 *
 * Every skill wraps its formula in Math.max(..., a.mdf / 10), so over-defending
 * never heals: damage collapses to the attacker's mdf/10 instead. That is why
 * def has a ceiling here - past it an enemy stops being tough and becomes a
 * brick (100 damage per hit against 190k HP).
 *
 * The second stat is pdr/mdr rather than mdf on purpose: no damage formula in
 * this project reads b.mdf. Magic defence is b.mat (SkillFormula $attack1
 * case 2/14), and mat is also the enemy's own magic attack, so raising it would
 * silently turn a defensive bonus into an offensive one.
 *
 * The rank is carried by a synthetic trait object appended in
 * Game_Enemy#traitObjects, so the HP multiplier and every effect use the same
 * trait codes the database uses (21 param, 22 xparam, 23 sparam, 11 element
 * rate, 34 attack times). They therefore stack with states and equipment the
 * normal way and need no cache invalidation: Game_Enemy#setup already reads mhp
 * through recoverAll, which is why paramBase must not be patched here.
 *
 * The roll is one weighted draw over the whole ladder, not "upgrade or not, then
 * which rank". Each rank's gacha weight is scaled by the party's own rarity, so
 * the chance of drawing a rank is proportional to that weight. A battle member of
 * rank m gives rank t the weight 1 + (m - t) while m >= t, and the weights of the
 * whole party are summed, so an R/SR/SSR/UR member gives R enemies x1.1 / x1.2 /
 * x1.3 / x1.4 per member (capped at x3): more members of the same tier raise it
 * further, and the further above the rank a member sits the more it counts. A UR
 * member also counts 1 against LR enemies, because UR is the top actor tier -
 * there is no LR actor state, so nothing else could ever reach them.
 *
 * The party's rarity is read from the passive states skills 402-406 apply
 * (605 UR / 606 SSR / 607 SR / 608 R / 609 N), which YEP_AutoPassiveStates folds
 * into states() even though <パッシブ隠蔽> hides them. Level gap (x3 cap) and gear
 * rarity (x2 cap) then scale the whole roll, and a map-authored rare spawn is cut
 * to 20%.
 *
 * Only troops 11..20 (雑魚戦1-10, built by enemy_troopPush) are eligible, so
 * bosses (troops 21+ / <BossEnemy>) and every event battle stay untouched.
 * Enemies already flagged rare by the map (var 242 rare pool, spawn slots 7/8)
 * may still be promoted, at a heavily reduced chance. Enemies the map flagged as
 * H attackers - name matched against state 91 「陵辱思考」's
 * <NameCondiAddState:エロ,Ｈ>, the same rule the engine uses - are capped at SSR,
 * see H_ATTACK_MAX_RANK. The action list cannot be used for this: every enemy
 * carries skill 893 in the shared action template.
 *
 * The last member of a generated troop is a hidden reserve slot that only the
 * reinforcement skill reveals (isSpareSpawnHidden). Hidden battlers are neither
 * alive nor dead, so they are never promoted: they would never reach the reward
 * pass and their bonus drop could not be collected.
 *
 * Load order: after every plugin that aliases the methods used here, i.e. right
 * before amyGameConflictPatch (which must stay last). Game_Troop#setup is also
 * aliased by YEP_BattleAICore, EnemyBook, BattleParallelEvent, MessageWindowPopup
 * and TRP_Particle; Game_Enemy#exp / #gold / #makeDropItems are wrapped by
 * YEP_EnemyLevels, YEP_OverkillBonus and YEP_ExtraEnemyDrops.
 */
(function() {
    'use strict';

    // =========================================================================
    // DEBUG - REMOVE BEFORE RELEASE
    // =========================================================================
    // forceRank: 0 = normal behaviour. 6..10 forces every eligible enemy of an
    //   eligible troop to that rank and ignores the chance roll, so the whole
    //   chain (prefix, HP, effect, exp/gold, drop) can be inspected in game.
    // log: one console line per enemy, copyable from the F12 console.
    // dumpPartyOnBattle: one block per battle with the party's live params,
    //   equipment, passive states and the story/dungeon position. A rank can
    //   only be judged against the content it belongs to: the same party reads
    //   atk 1001 on its weakest member and 17294 on its carry, so a flat
    //   multiplier means something completely different for each of them.
    // Both are OFF for release and are kept for the next balance pass: set
    // forceRank = 10 to see every rank at once, log = true to get the lines back.
    // The object is exposed as window.AGH_rareEnemyDebug, so it can be changed
    // live from the console without editing the file.
    var DEBUG_RARE_ENEMY = {
        forceRank: 0,
        log: false,
        dumpPartyOnBattle: true
    };

    // Rarity ranks. 1-5 are the normal band, 6-10 are R/SR/SSR/UR/LR - the same
    // ladder LotteryRearity uses on items, weapons and armors.
    //
    // Every rate becomes a trait 21 on its parameter, so it multiplies whatever
    // the level formula produced. YEP_BaseParamControl raises this project's
    // caps to 9999999 (MHP) and 99999 (the rest), so an x32 rank would only
    // clamp at a base HP of 312500 - far above any current enemy.
    //
    // DEF and the damage-taken multiplier are a guaranteed floor, not a random
    // effect: without them a rare enemy is a pure HP bag that the party still
    // shreds. The damage formula here is subtractive
    // ($attack1: (a.atk*2 - b.def) * level), so raising def by N removes a flat
    // N per hit instead of a share - the gain grows as the party's attack
    // grows, which is exactly the over-geared case this has to cover.
    //
    // def is capped by arithmetic, not by taste: a real troop enemy has ~1000
    // def and the party attacks for thousands, so x1.80 already removes 800 per
    // hit. Past that the damage collapses onto the a.mdf/10 minimum every skill
    // formula wraps around $attack1, and a x32-HP enemy taking 100 per hit is
    // not a challenge, just a wait. The rest of the endurance therefore comes
    // from pdr/mdr, which the engine applies after the formula.
    var FIRST_RANK = 6;
    var LAST_RANK = 10;
    // 5 is not an enemy rank: it is the actor tier N, which sits just below R on
    // the same ladder (see ACTOR_RARITY_STATES).
    var RANK_KEYS = { 5: 'N', 6: 'R', 7: 'SR', 8: 'SSR', 9: 'UR', 10: 'LR' };
    var RANK_HP_RATES = { 6: 2, 7: 4, 8: 8, 9: 16, 10: 32 };
    var RANK_DEF_RATES = { 6: 1.10, 7: 1.20, 8: 1.35, 9: 1.55, 10: 1.80 };
    // Offence. A rare enemy that only soaks damage is a delay, not a fight, and
    // LR is 8/1869 = 0.43% per enemy, so it has to be worth meeting. atk is the
    // physical power (a.atk * 2) and mat is the magic power (a.mat * 2) - and
    // mat doubles as magic defence, since $attack1 cases 2/14 defend with b.mat.
    var RANK_ATTACK_RATES = { 6: 1.10, 7: 1.20, 8: 1.32, 9: 1.45, 10: 1.60 };
    // agi only decides turn order here: YEP_X_BattleSysCTB and STB are both
    // disabled, so this is "strikes before the party can heal", not extra turns.
    var RANK_AGILITY_RATES = { 6: 1.05, 7: 1.10, 8: 1.15, 9: 1.20, 10: 1.28 };
    // pdr/mdr: multipliers on damage taken, so they are the one lever that is
    // safe at any party strength. mdf is NOT used - see the @help note.
    // This table is the single knob for how long a rare enemy lasts.
    var RANK_DAMAGE_TAKEN = { 6: 0.95, 7: 0.88, 8: 0.80, 9: 0.72, 10: 0.65 };
    var RANK_EXP_RATES = { 6: 1.3, 7: 1.6, 8: 2.2, 9: 3.0, 10: 4.0 };
    var RANK_GOLD_RATES = { 6: 1.3, 7: 1.6, 8: 2.2, 9: 3.0, 10: 4.0 };

    // The effect pool stacks multiplicatively on def: 絶対者 x2, 不落 x1.8,
    // 要塞 x1.6, 鉄壁 x1.4 and 堅牢 x1.25, on top of the floor. A real battle
    // produced def 984 -> 7970 (x8.1) from 絶対者+堅牢+不落, and that is the
    // wrong kind of tough: against the party's carry it is an 18% cut, while
    // every under-geared member collapses onto the a.mdf/10 minimum and stops
    // contributing at all. The total def rate is therefore capped, so def stays
    // a stat and pdr/mdr stays the part that actually decides the fight.
    var MAX_DEF_RATE = 2.5;

    // atk/mat need their own ceiling for the same reason: 絶対者 (x2), 覇王
    // (x1.8), 暴君 (x1.6) and 剛力 (x1.25) all multiply attack, so a lucky draw
    // reaches x9 on top of the floor and one-shots the back row. x3 keeps an LR
    // hit at roughly a quarter of a squishy member's HP.
    var MAX_ATTACK_RATE = 3.0;

    // The floor is also clamped against the party that is actually fighting.
    // The formula is subtractive, so a flat +800 def is ~6% of a carry's hit and
    // 100% of an under-geared member's: measured over party attack 1200..17294,
    // a fixed x1.80 turns "an LR enemy takes 50 hits" into "takes 115 hits",
    // which is a wall rather than a challenge. The floor may therefore never
    // remove more than this share of the party's unmodified damage - pdr/mdr
    // already carries the endurance, and it scales with nothing.
    var DEF_BONUS_MAX_CUT = 0.15;

    // Must stay identical to RARITY_DRAW_WEIGHTS in amygame.js (index 0 unused).
    // Ranks 1-5 are the "no upgrade" share, so the per-enemy upgrade chance is
    // exactly the gacha chance of drawing rank 6 or better: 229/1869 = 12.25%.
    var RARITY_WEIGHTS = [0, 640, 420, 280, 180, 120, 85, 60, 44, 32, 8];

    // Troops built per battle: 11-20 by enemy_troopPush (雑魚戦1-10). Troop 10 is
    // the H battle (henemy_troopPush) and 21+ are boss troops, both excluded.
    var FIRST_ELIGIBLE_TROOP_ID = 11;
    var LAST_ELIGIBLE_TROOP_ID = 20;

    // Map-authored rare enemies (spawn slots 7/8) may still be promoted, but the
    // chance is cut this much: they are already the map's rare spawn.
    //
    // State 480 「レアエネミー」 is NOT the marker to test: popEnemy_setUp records
    // it in ENEMY_PRESET_STATES and actor1_setup1 applies it to the actor
    // representation (var 20), while no enemy carries it in <defaultState>. The
    // Game_Enemy marker is var 242, the rare pool enemy_troopPush merges into the
    // normal pool, and it holds exactly the ids of those copies.
    var RARE_ENEMY_POOL_VARIABLE_ID = 242;
    var ALREADY_RARE_STATE_ID = 480;
    var ALREADY_RARE_CHANCE_FACTOR = 0.2;

    // Balance compensation for an over-levelled party: every level of gap adds
    // 2% to the chance, capped at 3x. The party's own gear pushes it further,
    // starting above rarity 5 (R) at 5% per rarity point, capped at 2x.
    var LEVEL_GAP_CHANCE_PER_LEVEL = 0.02;
    var LEVEL_GAP_CHANCE_MAX = 3.0;
    var EQUIP_RARITY_BASELINE = 5;
    var EQUIP_RARITY_CHANCE_PER_POINT = 0.05;
    var EQUIP_CHANCE_MAX = 2.0;

    // Chance that a rank also rolls one effect of each rank below it.
    var LOWER_RANK_EFFECT_CHANCE = 0.1;

    // Skill 893 「Ｈ攻撃」 is the zero-damage scene trigger: its own action slot 4
    // is gated by state 91 「陵辱思考」 and the skill only selects a target with
    // state 63 + 602, then fires switch 159. An enemy carrying it therefore
    // repeats a scene instead of dealing damage, so its rank is capped: a x16/x32
    // HP wall would replay that scene for most of the fight.
    //
    // The skill id itself is NOT the marker - every enemy carries the shared
    // action template 901,901,901,892,893, so testing it caps the whole game at
    // SSR. The marker is state 91, which the map attaches per enemy by name
    // through <NameCondiAddState:エロ,Ｈ> (see appendEnemyNameConditionStates).
    var H_ATTACK_GATE_STATE_ID = 91;
    var H_ATTACK_MAX_RANK = 8;

    // XParam / SParam ids of the engine, named for the effect tables below.
    var XPARAM = { HIT: 0, EVA: 1, CRI: 2, CEV: 3, MEV: 4, MRF: 5, CNT: 6, HRG: 7, MRG: 8, TRG: 9 };
    var SPARAM = { TGR: 0, GRD: 1, REC: 2, PHA: 3, MCR: 4, TCR: 5, PDR: 6, MDR: 7, FDR: 8, EXR: 9 };

    function paramRate(paramId, rate) {
        return { code: Game_BattlerBase.TRAIT_PARAM, dataId: paramId, value: rate };
    }
    function xparamRate(xparamId, rate) {
        return { code: Game_BattlerBase.TRAIT_XPARAM, dataId: xparamId, value: rate };
    }
    function sparamRate(sparamId, rate) {
        return { code: Game_BattlerBase.TRAIT_SPARAM, dataId: sparamId, value: rate };
    }
    function elementRate(elementId, rate) {
        return { code: Game_BattlerBase.TRAIT_ELEMENT_RATE, dataId: elementId, value: rate };
    }
    function attackTimes(times) {
        return { code: Game_BattlerBase.TRAIT_ATTACK_TIMES, dataId: 0, value: times };
    }

    // Distinct random elements, used by the resistance effects. Element 0 is
    // "-", so the draw starts at 1. A partial Fisher-Yates shuffle is used
    // instead of "draw until distinct": a retry loop would never terminate if
    // Math.random ever returned a constant.
    function randomElementTraits(count, rate) {
        var ids = [];
        for (var elementId = 1; elementId < $dataSystem.elements.length; elementId++) {
            ids.push(elementId);
        }
        var traits = [];
        var take = Math.min(count, ids.length);
        for (var i = 0; i < take; i++) {
            var index = i + Math.floor(Math.random() * (ids.length - i));
            var swapped = ids[i];
            ids[i] = ids[index];
            ids[index] = swapped;
            traits.push(elementRate(ids[i], rate));
        }
        return traits;
    }

    // One effect per rank, picked at random. The values follow the equipment
    // ladder of this database: code 21 is a multiplier on the base parameter,
    // 22/23 are additive rates, 11 is a damage-taken multiplier. The label is
    // only used by the debug log.
    //
    // Sign convention, taken from Armors/Weapons: sparam 6/7 (pdr/mdr, applied
    // by YEP_DamageCore) and sparam 4 (mcr) are MULTIPLIERS on damage taken and
    // MP spent, so 0.8 means 20% less. A value above 1 would weaken the enemy.
    // sparam 1 (grd) is not used: Game_Action#applyGuard only reads it while the
    // battler guards, and an enemy never does, so it would be a dead trait.
    var RANK_EFFECTS = {
        6: [
            function() { return { label: '剛力', traits: [paramRate(2, 1.25)] }; },
            function() { return { label: '堅牢', traits: [paramRate(3, 1.25)] }; },
            function() { return { label: '魔力', traits: [paramRate(4, 1.25)] }; },
            function() { return { label: '加護', traits: [paramRate(5, 1.25)] }; },
            function() { return { label: '俊足', traits: [paramRate(6, 1.25)] }; },
            function() { return { label: '会心', traits: [xparamRate(XPARAM.CRI, 0.15)] }; },
            function() { return { label: '見切り', traits: [xparamRate(XPARAM.EVA, 0.10)] }; },
            function() { return { label: '生命', traits: [xparamRate(XPARAM.HRG, 0.05)] }; }
        ],
        7: [
            function() { return { label: '強撃', traits: [paramRate(2, 1.40), xparamRate(XPARAM.CRI, 0.10)] }; },
            function() { return { label: '鉄壁', traits: [paramRate(3, 1.40), sparamRate(SPARAM.PDR, 0.9)] }; },
            function() { return { label: '魔導', traits: [paramRate(4, 1.40), xparamRate(XPARAM.MRG, 0.10)] }; },
            function() { return { label: '疾風', traits: [paramRate(6, 1.40), xparamRate(XPARAM.EVA, 0.10)] }; },
            function() { return { label: '祈り', traits: [paramRate(5, 1.40), xparamRate(XPARAM.MRG, 0.10)] }; },
            function() { return { label: '反撃', traits: [xparamRate(XPARAM.CNT, 0.20)] }; },
            function() { return { label: '属性耐性', traits: randomElementTraits(1, 0.70) }; }
        ],
        8: [
            function() { return { label: '暴君', traits: [paramRate(2, 1.60), paramRate(4, 1.60)] }; },
            function() { return { label: '要塞', traits: [paramRate(3, 1.60), paramRate(5, 1.60), sparamRate(SPARAM.PDR, 0.9), sparamRate(SPARAM.MDR, 0.9)] }; },
            function() { return { label: '迅雷', traits: [paramRate(6, 1.60), xparamRate(XPARAM.CRI, 0.20), xparamRate(XPARAM.EVA, 0.15)] }; },
            function() { return { label: '反射', traits: [xparamRate(XPARAM.MRF, 0.30)] }; },
            function() { return { label: '逆境', traits: [xparamRate(XPARAM.CNT, 0.30), xparamRate(XPARAM.CEV, 0.30)] }; },
            function() { return { label: '再生', traits: [xparamRate(XPARAM.HRG, 0.15), xparamRate(XPARAM.MRG, 0.10)] }; },
            function() { return { label: '二属性耐性', traits: randomElementTraits(2, 0.60) }; }
        ],
        9: [
            function() { return { label: '覇王', traits: [paramRate(2, 1.80), paramRate(4, 1.80), xparamRate(XPARAM.CRI, 0.25)] }; },
            function() { return { label: '不落', traits: [paramRate(3, 1.80), paramRate(5, 1.80), sparamRate(SPARAM.PDR, 0.8), sparamRate(SPARAM.MDR, 0.8)] }; },
            function() { return { label: '神速', traits: [paramRate(6, 1.80), xparamRate(XPARAM.EVA, 0.20), xparamRate(XPARAM.CNT, 0.20)] }; },
            function() { return { label: '万全', traits: [sparamRate(SPARAM.PDR, 0.85), sparamRate(SPARAM.MDR, 0.85), xparamRate(XPARAM.MEV, 0.30)] }; },
            function() { return { label: '三属性耐性', traits: randomElementTraits(3, 0.50) }; }
        ],
        10: [
            function() { return { label: '絶対者', traits: [paramRate(2, 2.0), paramRate(3, 2.0), paramRate(4, 2.0), paramRate(5, 2.0), paramRate(6, 2.0)] }; },
            function() { return { label: '不滅', traits: [xparamRate(XPARAM.HRG, 0.30), xparamRate(XPARAM.MRG, 0.30), sparamRate(SPARAM.PDR, 0.7), sparamRate(SPARAM.MDR, 0.7)] }; },
            function() { return { label: '連撃', traits: [attackTimes(1)] }; },
            function() { return { label: '完全防御', traits: [xparamRate(XPARAM.CEV, 0.50), xparamRate(XPARAM.MEV, 0.50), sparamRate(SPARAM.PDR, 0.8), sparamRate(SPARAM.MDR, 0.8)] }; },
            function() { return { label: '五属性耐性', traits: randomElementTraits(5, 0.50) }; }
        ]
    };

    function rankWeightTotal(firstRank, lastRank) {
        var total = 0;
        for (var rank = firstRank; rank <= lastRank; rank++) total += RARITY_WEIGHTS[rank];
        return total;
    }

    // The rarity a battle member fights at is a passive state, not a parameter:
    // skills 402-406 (レアリティ/UR..N) apply states 605-609, and
    // YEP_AutoPassiveStates folds passives into states()/isStateAffected() even
    // though <パッシブ隠蔽> keeps them out of the status window. The values are
    // the gacha ladder itself, so a member rank and an enemy rank compare
    // directly - N sits just below R. There is no LR actor tier (UR is the top),
    // which is why the boost uses max(0, ...) rather than requiring member > enemy.
    var ACTOR_RARITY_STATES = { 605: 9, 606: 8, 607: 7, 608: 6, 609: 5 };

    function actorRarityRank(actor) {
        var best = 0;
        for (var stateId in ACTOR_RARITY_STATES) {
            if (!ACTOR_RARITY_STATES.hasOwnProperty(stateId)) continue;
            var rank = ACTOR_RARITY_STATES[stateId];
            if (rank <= best) continue;
            if (actor.isStateAffected(Number(stateId))) best = rank;
        }
        return best;
    }

    // The party's own rarity raises the chance of every rank it is at or above.
    // Each such member contributes 1 + (member rank - enemy rank), so an R member
    // counts 1 for R enemies, an SR member 2 and an LR member 5 - the ratio the
    // ladder asked for. A member below the rank does not count at all, with one
    // exception: there is no actor tier above UR, so a UR member still counts 1
    // against LR enemies (TOP_ACTOR_RANK). Summing over the party is what makes
    // "more members of the same rarity" matter, and the cap keeps a full UR party
    // from turning every battle into a rare one.
    var PARTY_RARITY_CHANCE_PER_WEIGHT = 0.10;
    var PARTY_RARITY_CHANCE_MAX = 3.0;
    var TOP_ACTOR_RANK = 9;

    function partyRarityFactor(rank, memberRanks) {
        var weight = 0;
        for (var i = 0; i < memberRanks.length; i++) {
            var memberRank = memberRanks[i];
            if (!memberRank) continue;
            var distance = memberRank - rank;
            if (distance < 0) {
                if (memberRank < TOP_ACTOR_RANK) continue;
                distance = 0;
            }
            weight += 1 + distance;
        }
        if (!weight) return 1;
        return Math.min(PARTY_RARITY_CHANCE_MAX, 1 + weight * PARTY_RARITY_CHANCE_PER_WEIGHT);
    }

    // One factor per enemy rank, built once per battle because the party cannot
    // change inside Game_Troop#setup.
    function buildRankFactors(memberRanks) {
        var factors = {};
        for (var rank = FIRST_RANK; rank <= LAST_RANK; rank++) {
            factors[rank] = partyRarityFactor(rank, memberRanks);
        }
        return factors;
    }

    // The weight a rank carries in the upgrade roll: the gacha weight scaled by
    // the party factor. The roll is a single draw over the whole ladder, so
    // scaling a rank's weight scales that rank's final chance by exactly the same
    // amount - R enemies become up to x3 as likely for a UR party while LR
    // enemies only reach x1.6, because nothing can be more than one tier above
    // the best member.
    function rareRankWeight(rank, factors) {
        return RARITY_WEIGHTS[rank] * factors[rank];
    }

    function rareUpgradeWeightTotal(factors) {
        var total = 0;
        for (var rank = FIRST_RANK; rank <= LAST_RANK; rank++) total += rareRankWeight(rank, factors);
        return total;
    }

    // True for an enemy that came out of one of the map's rare spawn slots.
    function isAlreadyRareSpawn(enemy) {
        if (enemy.isStateAffected(ALREADY_RARE_STATE_ID)) return true;
        var rarePool = $gameVariables.value(RARE_ENEMY_POOL_VARIABLE_ID);
        if (!rarePool || !rarePool.length) return false;
        return rarePool.indexOf(enemy.enemyId()) >= 0;
    }

    // Upgrade chance of one enemy. The rank ratios come from the party-weighted
    // weights, so this is a single roll over the whole ladder rather than
    // "upgrade or not, then which rank": the gap and gear factors only decide how
    // often the roll happens, and the party's rarity decides how much of the
    // upgrade share each rank takes.
    function rareEnemyChance(enemy, context) {
        var normalWeight = rankWeightTotal(1, FIRST_RANK - 1);
        var chance = context.rareWeightTotal / (normalWeight + context.rareWeightTotal);
        var enemyLevel = Number(enemy.level) || 0;
        if (enemyLevel > 0) {
            var levelGap = context.partyLevel - enemyLevel;
            if (levelGap > 0) {
                chance *= Math.min(LEVEL_GAP_CHANCE_MAX, 1 + levelGap * LEVEL_GAP_CHANCE_PER_LEVEL);
            }
        }
        var equipBonus = (context.averageEquipRarity - EQUIP_RARITY_BASELINE) * EQUIP_RARITY_CHANCE_PER_POINT;
        if (equipBonus > 0) chance *= Math.min(EQUIP_CHANCE_MAX, 1 + equipBonus);
        if (isAlreadyRareSpawn(enemy)) chance *= ALREADY_RARE_CHANCE_FACTOR;
        return Math.min(1, chance);
    }

    // Same weighted draw as the gacha, restricted to the five rare ranks and
    // weighted by the party factor, so the share of each rank follows the party.
    function drawRareEnemyRank(context) {
        var roll = Math.random() * context.rareWeightTotal;
        for (var rank = FIRST_RANK; rank <= LAST_RANK; rank++) {
            roll -= rareRankWeight(rank, context.rankFactors);
            if (roll < 0) return rank;
        }
        return LAST_RANK;
    }

    function pickRankEffect(rank) {
        var pool = RANK_EFFECTS[rank];
        return pool[Math.floor(Math.random() * pool.length)]();
    }

    // Party level and gear are constant for the whole setup, so they are counted
    // once per battle instead of once per enemy. averageAttackPower is what the
    // def floor is clamped against: $attack1 computes (a.atk*2 - b.def) * level,
    // so the same def bonus is worth very different amounts depending on how
    // hard the party hits.
    function buildRareEnemyContext() {
        var members = $gameParty.battleMembers();
        var levelTotal = 0;
        var equipRarityTotal = 0;
        var equipCount = 0;
        var atkMin = Infinity;
        var atkMax = 0;
        var atkTotal = 0;
        var matMin = Infinity;
        var matMax = 0;
        var memberRanks = [];
        for (var i = 0; i < members.length; i++) {
            var actor = members[i];
            memberRanks.push(actorRarityRank(actor));
            levelTotal += actor.level;
            atkTotal += actor.atk;
            if (actor.atk < atkMin) atkMin = actor.atk;
            if (actor.atk > atkMax) atkMax = actor.atk;
            if (actor.mat < matMin) matMin = actor.mat;
            if (actor.mat > matMax) matMax = actor.mat;
            var equips = actor.equips();
            for (var j = 0; j < equips.length; j++) {
                var equip = equips[j];
                if (!equip) continue;
                var rarity = Number(equip.meta['LotteryRearity']);
                if (!rarity) continue;
                equipRarityTotal += rarity;
                equipCount++;
            }
        }
        var context = {
            partyLevel: members.length ? levelTotal / members.length : 0,
            averageEquipRarity: equipCount ? equipRarityTotal / equipCount : EQUIP_RARITY_BASELINE,
            // x2 because the formula doubles the attack stat, not the def.
            averageAttackPower: members.length ? (atkTotal / members.length) * 2 : 0,
            atkMin: members.length ? atkMin : 0,
            atkMax: atkMax,
            matMin: members.length ? matMin : 0,
            matMax: matMax,
            // The rank of every battle member (0 = no rarity state) and the
            // resulting per-rank chance multiplier, so neither is rebuilt per
            // enemy.
            memberRanks: memberRanks,
            rankFactors: buildRankFactors(memberRanks),
            rareWeightTotal: 0
        };
        context.rareWeightTotal = rareUpgradeWeightTotal(context.rankFactors);
        return context;
    }

    function isEligibleEnemy(enemy) {
        var enemyData = enemy.enemy();
        if (!enemyData || !enemyData.name) return false;
        return !enemyData.meta['BossEnemy'];
    }

    // True only for an enemy the map actually flagged as an H attacker. The
    // action list is useless here (see H_ATTACK_SKILL_ID), so this repeats the
    // rule the engine uses: state 91's <NameCondiAddState> patterns matched
    // against the enemy name the map assigned.
    function isHAttackEnemy(enemy) {
        if (enemy.isStateAffected(H_ATTACK_GATE_STATE_ID)) return true;
        var gate = $dataStates[H_ATTACK_GATE_STATE_ID];
        if (!gate || !gate.meta) return false;
        var patterns = gate.meta['NameCondiAddState'];
        if (!patterns) return false;
        var name = enemy.enemy().name;
        patterns = String(patterns).split(',');
        for (var i = 0; i < patterns.length; i++) {
            if (name.match(patterns[i])) return true;
        }
        return false;
    }

    // Collapses every code-21 trait of one parameter into a single capped one.
    // The effect pool is drawn independently per rank, so the same parameter can
    // be multiplied by several effects at once; this keeps the total bounded
    // without touching what each effect is worth on its own.
    function capParamRate(traits, paramId, cap) {
        var total = 1;
        var found = false;
        for (var i = 0; i < traits.length; i++) {
            var trait = traits[i];
            if (trait.code !== Game_BattlerBase.TRAIT_PARAM || trait.dataId !== paramId) continue;
            total *= trait.value;
            found = true;
        }
        if (!found || total <= cap) return traits;
        var kept = [];
        for (var j = 0; j < traits.length; j++) {
            var other = traits[j];
            if (other.code === Game_BattlerBase.TRAIT_PARAM && other.dataId === paramId) continue;
            kept.push(other);
        }
        kept.push(paramRate(paramId, cap));
        return kept;
    }

    // Def rate for one rank, clamped against the party that is actually here.
    // The formula is subtractive, so the same +800 def is a rounding error for
    // a carry and the whole hit for an under-geared member: measured over party
    // attack 1200..17294 the fixed x1.80 ladder turned "an LR enemy takes 50
    // hits" into "takes 115 hits". DEF_BONUS_MAX_CUT bounds that, so the rank
    // means the same thing whether the party is level 15 or level 99.
    function rareEnemyDefRate(enemy, rank, context) {
        var rate = RANK_DEF_RATES[rank];
        var baseDef = enemy.def;
        if (!baseDef || !context) return rate;
        var power = context.averageAttackPower;
        // Already a wall: a def bonus cannot change a hit that is floored
        // anyway, and a party that buffs itself mid-fight must not be punished
        // for the weaker snapshot taken at setup.
        if (!(power > baseDef)) return 1;
        var normalDamage = power - baseDef;
        var maxDef = power - (1 - DEF_BONUS_MAX_CUT) * normalDamage;
        var targetDef = baseDef * rate;
        if (targetDef > maxDef) targetDef = maxDef;
        if (targetDef <= baseDef) return 1;
        return targetDef / baseDef;
    }

    // Applies the rank and returns the effect labels (used by the debug log).
    function applyRareEnemyRank(enemy, rank, context) {
        if (rank > H_ATTACK_MAX_RANK && isHAttackEnemy(enemy)) rank = H_ATTACK_MAX_RANK;
        var traits = [
            paramRate(0, RANK_HP_RATES[rank]),
            paramRate(2, RANK_ATTACK_RATES[rank]),
            paramRate(4, RANK_ATTACK_RATES[rank]),
            paramRate(6, RANK_AGILITY_RATES[rank]),
            paramRate(3, rareEnemyDefRate(enemy, rank, context)),
            sparamRate(SPARAM.PDR, RANK_DAMAGE_TAKEN[rank]),
            sparamRate(SPARAM.MDR, RANK_DAMAGE_TAKEN[rank])
        ];
        var labels = [];
        var own = pickRankEffect(rank);
        labels.push(own.label);
        traits = traits.concat(own.traits);
        for (var lowerRank = FIRST_RANK; lowerRank < rank; lowerRank++) {
            if (Math.random() >= LOWER_RANK_EFFECT_CHANCE) continue;
            var extra = pickRankEffect(lowerRank);
            labels.push(extra.label);
            traits = traits.concat(extra.traits);
        }
        traits = capParamRate(traits, 3, MAX_DEF_RATE / enemy.paramRate(3));
        traits = capParamRate(traits, 2, MAX_ATTACK_RATE / enemy.paramRate(2));
        traits = capParamRate(traits, 4, MAX_ATTACK_RATE / enemy.paramRate(4));
        enemy._rareEnemyRank = rank;
        enemy._rareEnemyTraits = { traits: traits };
        enemy._rareEnemyEffectLabels = labels;
        // mhp changed, so the full heal Game_Enemy#setup performed has to be
        // repeated against the new maximum.
        enemy.refresh();
        enemy.setHp(enemy.mhp);
        enemy.setMp(enemy.mmp);
        return labels;
    }

    function debugLog(text) {
        if (DEBUG_RARE_ENEMY.log) console.log(text);
    }

    // DEBUG - REMOVE BEFORE RELEASE.
    // One block per battle: the party's live params, equipment and states, plus
    // the story and dungeon position. A rank cannot be judged from the enemy
    // side alone - the same party reads atk 1001 on its weakest member and
    // 17294 on its carry, and the content behind the numbers decides whether
    // that spread is normal progress or an over-levelled party.
    var MAIN_QUEST_VARIABLES = [135, 136, 137, 138, 139, 140];
    var EVENT_PROGRESS_VARIABLE = 528;
    var DUNGEON_FLOOR_VARIABLE = 232;
    var ENEMY_LEVEL_VARIABLE = 270;
    var debugPartyDumped = false;

    function debugDumpParty() {
        if (!DEBUG_RARE_ENEMY.log || !DEBUG_RARE_ENEMY.dumpPartyOnBattle) return;
        if (debugPartyDumped) return;
        debugPartyDumped = true;
        var members = $gameParty.battleMembers();
        var quest = [];
        for (var q = 0; q < MAIN_QUEST_VARIABLES.length; q++) {
            quest.push($gameVariables.value(MAIN_QUEST_VARIABLES[q]));
        }
        debugLog('[rareEnemy][party] ' + members.length +
            ' | main quest 135-140 [' + quest.join(',') + ']' +
            ' | event ' + EVENT_PROGRESS_VARIABLE + ' ' + $gameVariables.value(EVENT_PROGRESS_VARIABLE) +
            ' | dungeon floor ' + DUNGEON_FLOOR_VARIABLE + ' ' + $gameVariables.value(DUNGEON_FLOOR_VARIABLE) +
            ' | enemy lv ' + ENEMY_LEVEL_VARIABLE + ' ' + $gameVariables.value(ENEMY_LEVEL_VARIABLE));
        for (var i = 0; i < members.length; i++) {
            var actor = members[i];
            debugLog('[rareEnemy][party]   #' + (i + 1) + ' ' + actor.name() +
                ' (' + actor.currentClass().name + ') Lv' + actor.level +
                '/' + actor.maxLevel() +
                ' hp ' + actor.hp + '/' + actor.mhp + ' mp ' + actor.mp +
                ' | atk ' + actor.atk + ' def ' + actor.def +
                ' mat ' + actor.mat + ' mdf ' + actor.mdf +
                ' agi ' + actor.agi + ' luk ' + actor.luk);
            var equips = actor.equips();
            var slotLabels = [];
            var rarityTotal = 0;
            var rarityCount = 0;
            for (var e = 0; e < equips.length; e++) {
                var equip = equips[e];
                if (!equip) continue;
                var equipRarity = Number(equip.meta['LotteryRearity']) || 0;
                var slotName = $dataSystem.equipTypes[e + 1] || ('slot' + (e + 1));
                slotLabels.push(slotName + ':' + equip.name + '(r' + equipRarity + ')');
                if (equipRarity) {
                    rarityTotal += equipRarity;
                    rarityCount++;
                }
            }
            debugLog('[rareEnemy][party]      equip ' + (slotLabels.join(' ') || 'none') +
                ' | avg rarity ' + (rarityCount ? (rarityTotal / rarityCount).toFixed(1) : '-'));
        }
        // The state list is printed by dumpBattleMemberStates below, together with
        // the passive sources, so it is not repeated here.
        dumpBattleMemberStates();
    }

    // DEBUG - REMOVE BEFORE RELEASE.
    // Which passive states a battle member actually carries, and where each one
    // comes from. YEP_AutoPassiveStates merges actor + class + every equip + every
    // learned skill into passiveStatesRaw(); Game_BattlerBase#states() appends that
    // list, so a <パッシブ隠蔽> state is invisible in the status window but is a
    // real state for isStateAffected(). That is exactly why the rarity rank is read
    // from states: skills 402-406 carry <Passive State: 605..609>, and nothing in
    // the parameter block reveals the tier.
    //
    // Two lists are printed per source on purpose. The raw one is every
    // <Passive State: N> the object declares; the resolved one is what survived
    // meetPassiveStateCondition() (and battle-test skill injection), which is what
    // the rank check reads.
    function formatPassiveStateIds(ids) {
        var labels = [];
        for (var i = 0; i < ids.length; i++) {
            var state = $dataStates[ids[i]];
            // State 0 is not a state. Every actor inherits YEP_AutoPassiveStates'
            // "Actor Passives" parameter, and its empty tokens become 0 through
            // parseInt('') || 0, so the raw list starts and ends with one. The
            // condition gate discards them before they can be applied; printing
            // them as "0 ?" only makes the line look broken.
            if (!state) continue;
            labels.push(ids[i] + ' ' + state.name);
        }
        return labels.join(', ') || '-';
    }

    function formatPassiveSource(label, obj) {
        if (!obj || !obj.passiveStates || !obj.passiveStates.length) return '';
        return ' | ' + label + ' [' + formatPassiveStateIds(obj.passiveStates) + ']';
    }

    function dumpBattleMemberStates() {
        var members = $gameParty.battleMembers();
        debugLog('[rareEnemy][states] ' + members.length + ' battle members | ' +
            'actor rarity states 605 UR / 606 SSR / 607 SR / 608 R / 609 N (no LR tier)');
        for (var i = 0; i < members.length; i++) {
            var actor = members[i];
            var raw = actor.passiveStatesRaw ? actor.passiveStatesRaw() : [];
            var rank = actorRarityRank(actor);
            debugLog('[rareEnemy][states]   #' + (i + 1) + ' ' + actor.name() +
                ' Lv' + actor.level + '/' + actor.maxLevel() +
                ' | rank ' + (rank ? RANK_KEYS[rank] + '(' + rank + ')' : 'none') +
                ' | passives ' + formatPassiveStateIds(raw));
            var source = '';
            source += formatPassiveSource('actor', actor.actor());
            source += formatPassiveSource('class', actor.currentClass());
            var equips = actor.equips();
            for (var e = 0; e < equips.length; e++) {
                source += formatPassiveSource('equip' + (e + 1), equips[e]);
            }
            var skills = actor.skills();
            for (var s = 0; s < skills.length; s++) {
                source += formatPassiveSource('skill' + skills[s].id, skills[s]);
            }
            debugLog('[rareEnemy][states]      sources' + (source || ' none'));
            var states = actor.states();
            var stateLabels = [];
            for (var t = 0; t < states.length; t++) {
                stateLabels.push(states[t].id + ' ' + states[t].name);
            }
            debugLog('[rareEnemy][states]      states ' + (stateLabels.join(', ') || 'none'));
        }
    }

    // DEBUG - REMOVE BEFORE RELEASE.
    // Console helpers, because the per-battle dump only fires once:
    //   AGH_rareEnemyDebug.dumpStates()      - rerun the block above right now
    //   AGH_rareEnemyDebug.findState(605)    - who carries state 605 ("UR")
    //   AGH_rareEnemyDebug.findState('UR')   - same, by name
    // findState matches an id exactly and a name by substring, so it also answers
    // "who has レアリティ" or "who has レアエネミー".
    function findStateOnParty(term) {
        var members = $gameParty.battleMembers();
        var wantedId = Number(term);
        var wantedName = String(term);
        var found = [];
        for (var i = 0; i < members.length; i++) {
            var actor = members[i];
            var states = actor.states();
            for (var s = 0; s < states.length; s++) {
                var state = states[s];
                var hit = wantedId > 0 ? state.id === wantedId
                    : String(state.name).indexOf(wantedName) >= 0;
                if (!hit) continue;
                found.push('#' + (i + 1) + ' ' + actor.name() + ' ' + state.id + ' ' + state.name);
            }
        }
        var text = '[rareEnemy][states] ' + term + ' -> ' +
            (found.length ? found.join(' | ') : 'no battle member carries it');
        console.log(text);
        return found;
    }

    function dumpStatesNow() {
        dumpBattleMemberStates();
    }

    // DEBUG - REMOVE BEFORE RELEASE.
    // Half the effect table changes no base parameter (連撃, 反撃, 会心, 見切り,
    // 反射, 逆境, 完全防御, the element resistances), so atk..luk staying equal
    // proves nothing about them. This snapshot reads back what the engine
    // actually resolves through the trait object, so those effects become
    // verifiable in the log instead of being taken on trust.
    var XPARAM_NAMES = ['hit', 'eva', 'cri', 'cev', 'mev', 'mrf', 'cnt', 'hrg', 'mrg', 'trg'];
    var SPARAM_NAMES = ['tgr', 'grd', 'rec', 'pha', 'mcr', 'tcr', 'pdr', 'mdr', 'fdr', 'exr'];

    function readTraitRates(enemy) {
        var xparams = [];
        for (var i = 0; i < XPARAM_NAMES.length; i++) xparams.push(enemy.xparam(i));
        var sparms = [];
        for (var j = 0; j < SPARAM_NAMES.length; j++) sparms.push(enemy.sparam(j));
        var elements = [];
        for (var k = 1; k < $dataSystem.elements.length; k++) elements.push(enemy.elementRate(k));
        return { xparams: xparams, sparms: sparms, elements: elements, attacks: enemy.attackTimesAdd() };
    }

    function formatPercent(value) {
        return (value * 100).toFixed(1) + '%';
    }

    // Only the values that moved are printed, so a short line means a single
    // stat effect and a long one means several landed at once.
    function formatRateChanges(before, after) {
        var parts = [];
        var i;
        for (i = 0; i < after.xparams.length; i++) {
            if (before.xparams[i] === after.xparams[i]) continue;
            parts.push(XPARAM_NAMES[i] + ' ' + formatPercent(before.xparams[i]) +
                '->' + formatPercent(after.xparams[i]));
        }
        for (i = 0; i < after.sparms.length; i++) {
            if (before.sparms[i] === after.sparms[i]) continue;
            parts.push(SPARAM_NAMES[i] + ' ' + formatPercent(before.sparms[i]) +
                '->' + formatPercent(after.sparms[i]));
        }
        for (i = 0; i < after.elements.length; i++) {
            if (before.elements[i] === after.elements[i]) continue;
            parts.push('el' + (i + 1) + ' ' + formatPercent(before.elements[i]) +
                '->' + formatPercent(after.elements[i]));
        }
        if (before.attacks !== after.attacks) {
            parts.push('attacks ' + before.attacks + '->' + after.attacks);
        }
        return parts.length ? ' | rates ' + parts.join(' ') : '';
    }

    // DEBUG - REMOVE BEFORE RELEASE.
    // The party's rarity is what the chance roll now leans on, so it is reported
    // once per battle: how many battle members sit on each tier, and the chance
    // multiplier each enemy rank gets from them.
    function formatPartyRanks(memberRanks) {
        var counts = {};
        var labels = [];
        for (var i = 0; i < memberRanks.length; i++) {
            var rank = memberRanks[i] || 0;
            counts[rank] = (counts[rank] || 0) + 1;
        }
        for (var r = LAST_RANK; r >= 5; r--) {
            if (counts[r]) labels.push(RANK_KEYS[r] + counts[r]);
        }
        return labels.join(' ') || 'none';
    }

    function formatRankBoosts(factors) {
        var labels = [];
        for (var rank = FIRST_RANK; rank <= LAST_RANK; rank++) {
            labels.push(RANK_KEYS[rank] + ' x' + factors[rank].toFixed(2));
        }
        return labels.join(' ');
    }

    function applyRareEnemyRanks(troop, troopId) {
        if (troopId < FIRST_ELIGIBLE_TROOP_ID || troopId > LAST_ELIGIBLE_TROOP_ID) return;
        var members = troop.members();
        if (!members.length) return;
        debugDumpParty();
        var context = buildRareEnemyContext();
        var forced = Number(DEBUG_RARE_ENEMY.forceRank) || 0;
        debugLog('[rareEnemy] troop ' + troopId + ' "' + troop.troop().name + '"' +
            ' members ' + members.length +
            ' | party lv ' + context.partyLevel.toFixed(1) +
            ' | equip rarity ' + context.averageEquipRarity.toFixed(1) +
            ' | party atk ' + context.atkMin + '-' + context.atkMax +
            ' mat ' + context.matMin + '-' + context.matMax +
            ' | party ranks ' + formatPartyRanks(context.memberRanks) +
            ' | rank boost ' + formatRankBoosts(context.rankFactors) +
            (forced ? ' | FORCED rank ' + RANK_KEYS[forced] : ''));
        var upgraded = 0;
        var reserves = 0;
        for (var i = 0; i < members.length; i++) {
            var enemy = members[i];
            // The last member of a generated troop is a hidden reserve slot
            // (isSpareSpawnHidden) that only the reinforcement skill reveals. A
            // hidden battler is neither alive nor dead, so it never reaches
            // Game_Troop#makeDropItems and its bonus drop could never be
            // collected - the spare slot stays normal.
            if (enemy.isHidden()) {
                reserves++;
                continue;
            }
            if (!isEligibleEnemy(enemy)) {
                debugLog('[rareEnemy]   #' + (i + 1) + ' id' + enemy.enemyId() +
                    ' skipped: ineligible (no name / <BossEnemy>)');
                continue;
            }
            var chance = rareEnemyChance(enemy, context);
            var roll = Math.random();
            var rank = roll < chance ? drawRareEnemyRank(context) : 0;
            if (forced) rank = forced;
            var base = '#' + (i + 1) + ' id' + enemy.enemyId() +
                ' "' + enemy.originalName() + '"' +
                ' lv' + enemy.level +
                ' chance ' + (chance * 100).toFixed(1) + '%' +
                ' roll ' + roll.toFixed(3);
            if (!rank) {
                debugLog('[rareEnemy]   ' + base + ' -> none');
                continue;
            }
            var hpBefore = enemy.mhp;
            var paramsBefore = [
                enemy.atk, enemy.def, enemy.mat, enemy.mdf, enemy.agi
            ];
            // exp()/gold() are multiplied by the rank, so they have to be read
            // before the rank is applied to report the real base value.
            var expBefore = enemy.exp();
            var goldBefore = enemy.gold();
            var ratesBefore = DEBUG_RARE_ENEMY.log ? readTraitRates(enemy) : null;
            var labels = applyRareEnemyRank(enemy, rank, context);
            upgraded++;
            // applyRareEnemyRank lowers the rank of an H attack enemy, so the
            // applied rank is the one to report, not the drawn one.
            var appliedRank = enemy._rareEnemyRank;
            debugLog('[rareEnemy]   ' + base + (forced ? ' FORCED' : '') +
                ' -> ' + RANK_KEYS[appliedRank] +
                (appliedRank !== rank ? ' (capped from ' + RANK_KEYS[rank] + ')' : '') +
                ' | hp ' + hpBefore + '->' + enemy.mhp +
                ' | atk ' + paramsBefore[0] + '->' + enemy.atk +
                ' def ' + paramsBefore[1] + '->' + enemy.def +
                ' mat ' + paramsBefore[2] + '->' + enemy.mat +
                ' mdf ' + paramsBefore[3] + '->' + enemy.mdf +
                ' agi ' + paramsBefore[4] + '->' + enemy.agi +
                ' | exp ' + expBefore + '->' + enemy.exp() +
                ' gold ' + goldBefore + '->' + enemy.gold() +
                (ratesBefore ? formatRateChanges(ratesBefore, readTraitRates(enemy)) : '') +
                ' | name ' + enemy.originalName() +
                ' | ' + labels.join('+'));
        }
        if (upgraded) {
            debugLog('[rareEnemy] troop ' + troopId + ': ' + upgraded + '/' + members.length +
                ' upgraded' + (reserves ? ' (' + reserves + ' reserve slot skipped)' : ''));
        }
    }

    // --- bonus drop ----------------------------------------------------------
    // Rarity -> item ids, built once. Ownership rules are applied per draw
    // because the party inventory changes while the game runs.
    var itemIdsByRarity = null;

    function itemIdsOfRarity(rarity) {
        if (!itemIdsByRarity) {
            itemIdsByRarity = {};
            for (var itemId = 1; itemId < $dataItems.length; itemId++) {
                var item = $dataItems[itemId];
                if (!item) continue;
                if (item.meta['GatchaOutOfRange']) continue;
                // Named itemRarity on purpose: a "var rarity" here would hoist over
                // the parameter and return the wrong bucket.
                var itemRarity = Number(item.meta['LotteryRearity']);
                if (!itemRarity) continue;
                if (!itemIdsByRarity[itemRarity]) itemIdsByRarity[itemRarity] = [];
                itemIdsByRarity[itemRarity].push(itemId);
            }
        }
        return itemIdsByRarity[rarity] || [];
    }

    function isItemAvailable(item) {
        if (Number(item.meta['Max Item']) === 1) return !$gameParty.hasItem(item);
        if (item.meta['GatchaHasRange']) return $gameParty.hasItem(item);
        return true;
    }

    // The bonus item is the tier directly below the enemy, so an R enemy hands out
    // a rarity-5 item and an LR enemy a UR one. It used to be a gacha-weighted draw
    // over rarities 1..rank-1, which made the top rank drop rarity 1 two times in
    // three (640/1861) - a reward that reads as a bug in play. Lower rarities are
    // only used when every item of the intended one is unavailable, because the
    // pools are small and most entries are <Max Item: 1>: once the party owns all
    // eight rarity-9 items an LR enemy starts handing out rarity 8.
    function drawRareDropItem(rank) {
        for (var rarity = rank - 1; rarity >= 1; rarity--) {
            var ids = itemIdsOfRarity(rarity);
            var available = [];
            for (var i = 0; i < ids.length; i++) {
                if (isItemAvailable($dataItems[ids[i]])) available.push(ids[i]);
            }
            if (!available.length) continue;
            return $dataItems[available[Math.floor(Math.random() * available.length)]];
        }
        return null;
    }

    // --- hooks ---------------------------------------------------------------
    var _Game_Troop_setup = Game_Troop.prototype.setup;
    Game_Troop.prototype.setup = function(troopId) {
        // One party dump per battle, not one per troop build.
        debugPartyDumped = false;
        _Game_Troop_setup.call(this, troopId);
        applyRareEnemyRanks(this, troopId);
    };

    var _Game_Enemy_traitObjects = Game_Enemy.prototype.traitObjects;
    Game_Enemy.prototype.traitObjects = function() {
        var objects = _Game_Enemy_traitObjects.call(this);
        if (this._rareEnemyTraits) objects.push(this._rareEnemyTraits);
        return objects;
    };

    // originalName is the single source both the emerge message (Game_Troop
    // #enemyNames) and Game_Enemy#name read, so the prefix shows up everywhere
    // without touching the database entry.
    var _Game_Enemy_originalName = Game_Enemy.prototype.originalName;
    Game_Enemy.prototype.originalName = function() {
        var name = _Game_Enemy_originalName.call(this);
        if (!this._rareEnemyRank) return name;
        return '[' + RANK_KEYS[this._rareEnemyRank] + '] ' + name;
    };

    var _Game_Enemy_exp = Game_Enemy.prototype.exp;
    Game_Enemy.prototype.exp = function() {
        var value = _Game_Enemy_exp.call(this);
        if (!this._rareEnemyRank) return value;
        return Math.floor(value * RANK_EXP_RATES[this._rareEnemyRank]);
    };

    var _Game_Enemy_gold = Game_Enemy.prototype.gold;
    Game_Enemy.prototype.gold = function() {
        var value = _Game_Enemy_gold.call(this);
        if (!this._rareEnemyRank) return value;
        return Math.floor(value * RANK_GOLD_RATES[this._rareEnemyRank]);
    };

    var _Game_Enemy_makeDropItems = Game_Enemy.prototype.makeDropItems;
    Game_Enemy.prototype.makeDropItems = function() {
        var drops = _Game_Enemy_makeDropItems.call(this);
        if (!this._rareEnemyRank) return drops;
        var bonus = drawRareDropItem(this._rareEnemyRank);
        debugLog('[rareEnemy]   drop for id' + this.enemyId() + ' "' + this.originalName() + '": ' +
            (bonus ? bonus.name + ' (rarity ' + bonus.meta['LotteryRearity'] + ')' : 'none'));
        if (bonus) drops.push(bonus);
        return drops;
    };

    // The reward pass only walks deadMembers(), so a rare enemy that never reached
    // isDead() silently gives no bonus drop. This logs the count the pass actually
    // sees, which is the only way to tell a missing roll from a missing member.
    var _Game_Troop_makeDropItems = Game_Troop.prototype.makeDropItems;
    Game_Troop.prototype.makeDropItems = function() {
        var rareAlive = 0;
        var rareDead = 0;
        var members = this.members();
        for (var i = 0; i < members.length; i++) {
            if (!members[i]._rareEnemyRank) continue;
            if (members[i].isDead()) rareDead++;
            else rareAlive++;
        }
        var drops = _Game_Troop_makeDropItems.call(this);
        if (rareAlive || rareDead) {
            debugLog('[rareEnemy] reward pass: rare dead ' + rareDead +
                ', rare not dead ' + rareAlive +
                ', drop list ' + drops.length);
        }
        return drops;
    };

    // DEBUG - REMOVE BEFORE RELEASE. Live handle so the forced rank and the log
    // can be changed from the F12 console without editing the file:
    //   AGH_rareEnemyDebug.forceRank = 0   // back to the real 12.25% roll
    //   AGH_rareEnemyDebug.forceRank = 10  // force [LR]
    // The three commands below re-run the per-battle dumps on demand, so one
    // battle is enough to inspect every member:
    //   AGH_rareEnemyDebug.dumpParty()     // params, equipment, story position
    //   AGH_rareEnemyDebug.dumpStates()    // passive states, their sources, rank
    //   AGH_rareEnemyDebug.findState(605)  // who carries a state (id or name)
    DEBUG_RARE_ENEMY.dumpParty = function() {
        debugPartyDumped = false;
        debugDumpParty();
    };
    DEBUG_RARE_ENEMY.dumpStates = dumpStatesNow;
    DEBUG_RARE_ENEMY.findState = findStateOnParty;
    window.AGH_rareEnemyDebug = DEBUG_RARE_ENEMY;
    if (DEBUG_RARE_ENEMY.log) {
        console.log('[rareEnemy] loaded: forceRank=' + DEBUG_RARE_ENEMY.forceRank +
            ' troops ' + FIRST_ELIGIBLE_TROOP_ID + '-' + LAST_ELIGIBLE_TROOP_ID +
            ' | AGH_rareEnemyDebug.forceRank = 0 to restore the normal roll' +
            ' | AGH_rareEnemyDebug.dumpStates() / .findState(605) / .dumpParty()');
    }
})();
