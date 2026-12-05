//! G1: the golden-game command language (`sim_core::play`): the parser, the
//! interpreter state machine and the native runner with the anti-cheat
//! verification after the game (golden/README.md).
mod common;

use sim_core::match_::{Action, Phase, Target};
use sim_core::play::{self, Check, Cmp, Command, DeckSpec, Interpreter, Op, Until, View};
use sim_core::record::ReplayLimits;
use sim_core::CardDb;

const HEADER: &str = "game t\nlevel paris-marais\nseed 2\ndeck starter\nmultiplier 0.3\n";

fn parse(body: &str) -> Result<play::Script, play::ParseError> {
    play::Script::parse(&format!("{HEADER}{body}"))
}

fn parse_err(text: &str) -> (usize, String) {
    let e = play::Script::parse(text).expect_err(text);
    (e.line, e.message)
}

fn view(phase: Phase, tick: u64) -> View {
    View { phase, wave: 1, tick, waves_won: 0, saved: None, hand: vec!["rifles".into(), "light_fence".into(), "rifles".into()] }
}

fn limits() -> ReplayLimits {
    ReplayLimits::for_config(&common::cfg())
}

#[test]
fn a_script_parses_into_its_header_and_commands() {
    let s = play::Script::parse(
        "# a comment line\n\
         game   wave1-won   # trailing comment\n\
         level  paris-marais\n\
         seed   2\n\
         deck   rifles, rifles militia\n\
         multiplier 0.3\n\
         \n\
         play 0 buildings 338,224\n\
         play rifles buildings 7\n\
         start\n\
         until wave_end\n\
         expect phase == wave_won\n\
         expect saved >= 0.5\n\
         next\n\
         step 20\n\
         until tick 400\n\
         until prep\n\
         retry\n\
         expect wave != 3\n\
         expect waves_won < 2\n\
         end\n",
    )
    .unwrap();
    assert_eq!(s.header.game, "wave1-won");
    assert_eq!(s.header.level, "paris-marais");
    assert_eq!(s.header.seed, 2);
    assert_eq!(s.header.deck, DeckSpec::Cards(vec!["rifles".into(), "rifles".into(), "militia".into()]));
    assert_eq!(s.header.multiplier.to_bits(), 0.3f32.to_bits());
    let lines: Vec<usize> = s.commands.iter().map(|c| c.line).collect();
    assert_eq!(lines, vec![8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    assert_eq!(s.commands[0].text, "play 0 buildings 338,224");
    assert!(matches!(s.commands[2].command, Command::Start));
    assert!(matches!(s.commands[13].command, Command::End));
    let starter = play::Script::parse(HEADER).unwrap();
    assert_eq!(starter.header.deck, DeckSpec::Starter);
    assert!(starter.commands.is_empty());
}

#[test]
fn parse_errors_name_the_line() {
    for (text, line, why) in [
        ("level paris-marais\nseed 2\ndeck starter\nmultiplier 0.3\nstart\n", 5, "missing header line `game`"),
        ("game t\nlevel paris-marais\nseed 2\ndeck starter\n", 4, "missing header line `multiplier`"),
        ("game t\ngame u\n", 2, "`game` given twice"),
        ("game t\nseed 0x2\n", 2, "seed \"0x2\""),
        ("game t\nseed -1\n", 2, "seed \"-1\""),
        ("game t\nmultiplier .3\n", 2, "multiplier \".3\""),
        ("game t\nmultiplier 1e-1\n", 2, "multiplier \"1e-1\""),
        ("game t\ndeck\n", 2, "deck needs `starter` or card ids"),
        ("game Bad Name\n", 1, "game takes one name"),
        ("game t/x\n", 1, "game name \"t/x\""),
    ] {
        let (l, m) = parse_err(text);
        assert_eq!(l, line, "{text:?}: {m}");
        assert!(m.contains(why), "{text:?}: {m}");
    }
    for (body, line, why) in [
        ("jump\n", 6, "unknown command `jump`"),
        ("start now\n", 6, "`start` takes no argument"),
        ("start\nseed 3\n", 7, "header line `seed` after the first command"),
        ("start\ngame u\n", 7, "header line `game` after the first command"),
        ("play rifles\n", 6, "play <hand index | card id> buildings i,j,..."),
        ("play rifles point 1,2\n", 6, "target `point` is not supported yet"),
        ("play rifles buildings 1,,2\n", 6, "building \"\""),
        ("play rifles buildings\n", 6, "play <hand index | card id> buildings i,j,..."),
        ("step\n", 6, "step <ticks>"),
        ("step 0\n", 6, "step needs at least 1 tick"),
        ("step -3\n", 6, "step \"-3\""),
        ("until dawn\n", 6, "until wave_end | prep | tick <n>"),
        ("until tick\n", 6, "until wave_end | prep | tick <n>"),
        ("expect phase == lost\n", 6, "phase \"lost\""),
        ("expect phase < prep\n", 6, "phase compares with == or != only"),
        ("expect supply == 3\n", 6, "unknown field `supply`"),
        ("expect wave = 3\n", 6, "operator \"=\""),
        ("expect wave == 1.5\n", 6, "wave \"1.5\""),
        ("expect saved >= 50%\n", 6, "saved \"50%\""),
        ("expect wave ==\n", 6, "expect <field> <op> <value>"),
        ("end\nstart\n", 7, "after `end`"),
        ("end\nend\n", 7, "after `end`"),
    ] {
        let e = parse(body).expect_err(body);
        assert_eq!(e.line, line, "{body:?}: {}", e.message);
        assert!(e.message.contains(why), "{body:?}: {}", e.message);
        assert!(e.to_string().starts_with(&format!("line {line}: ")), "{e}");
    }
}

#[test]
fn the_interpreter_turns_lines_into_ops() {
    let s = parse("play 2 buildings 5,6\nplay light_fence buildings 9\nstart\nstep 30\nuntil wave_end\nnext\nretry\nuntil tick 900\nuntil prep\nend\nstart\n").err();
    assert!(s.is_some(), "a command after end is refused");
    let s = parse("play 2 buildings 5,6\nplay light_fence buildings 9\nstart\nstep 30\nuntil wave_end\nnext\nretry\nuntil tick 900\nuntil prep\nend\n").unwrap();
    let lim = limits();
    let mut it = Interpreter::new(&s, lim.clone());
    let prep = view(Phase::Prep, 100);
    let running = view(Phase::Running, 140);
    assert_eq!(it.next(&prep), Op::Apply { line: 6, action: Action::PlayCard { hand_index: 2, target: Target::Buildings(vec![5, 6]) } });
    // A card id is the first card of the hand with that id.
    assert_eq!(it.next(&prep), Op::Apply { line: 7, action: Action::PlayCard { hand_index: 1, target: Target::Buildings(vec![9]) } });
    assert_eq!(it.next(&prep), Op::Apply { line: 8, action: Action::StartWave });
    // `step n` runs to an absolute tick.
    assert_eq!(it.next(&running), Op::Step { line: 9, stop: Until::Tick(170), max_ticks: lim.max_wave_ticks });
    assert_eq!(it.next(&running), Op::Step { line: 10, stop: Until::WaveEnd, max_ticks: lim.max_wave_ticks });
    assert_eq!(it.next(&view(Phase::WaveWon, 300)), Op::Apply { line: 11, action: Action::NextWave });
    assert_eq!(it.next(&prep), Op::Apply { line: 12, action: Action::RetryWave });
    assert_eq!(it.next(&prep), Op::Step { line: 13, stop: Until::Tick(900), max_ticks: lim.max_wave_ticks });
    assert_eq!(it.next(&prep), Op::Step { line: 14, stop: Until::Prep, max_ticks: lim.max_wave_ticks });
    assert_eq!(it.next(&prep), Op::Done);
    assert_eq!(it.next(&prep), Op::Done, "done stays done");
    // Steps never pass the match's tick bound.
    let mut it = Interpreter::new(&parse("step 5\n").unwrap(), lim.clone());
    assert_eq!(it.next(&view(Phase::Prep, lim.max_ticks - 3)), Op::Step { line: 6, stop: Until::Tick(lim.max_ticks + 2), max_ticks: 3 });
    // Until conditions.
    assert!(Until::WaveEnd.reached(Phase::WaveLost, 0) && !Until::WaveEnd.reached(Phase::Running, 0));
    assert!(Until::Prep.reached(Phase::Prep, 0) && !Until::Prep.reached(Phase::Running, 0));
    assert!(Until::Tick(10).reached(Phase::Running, 10) && !Until::Tick(10).reached(Phase::Running, 9));
    // The end of the script is an implicit `end`.
    let mut it = Interpreter::new(&parse("").unwrap(), lim);
    assert_eq!(it.next(&prep), Op::Done);
}

#[test]
fn interpreter_failures_name_the_line_and_the_check() {
    let lim = limits();
    let fail = |body: &str, v: &View| -> play::Failure {
        let mut it = Interpreter::new(&parse(body).unwrap(), lim.clone());
        loop {
            match it.next(v) {
                Op::Fail(f) => return f,
                Op::Done => panic!("{body:?}: no failure"),
                _ => {}
            }
        }
    };
    let prep = view(Phase::Prep, 0);
    let f = fail("play mortar buildings 1\n", &prep);
    assert_eq!((f.check, f.line), (Check::Action, Some(6)));
    assert!(f.message.contains("no `mortar` in hand (rifles, light_fence, rifles)"), "{f}");
    let f = fail("until wave_end\n", &prep);
    assert_eq!((f.check, f.line), (Check::Action, Some(6)));
    assert!(f.message.contains("no wave is running (phase prep)"), "{f}");
    let f = fail("until tick 5\n", &view(Phase::Prep, 9));
    assert!(f.message.contains("tick 5 is already past (tick 9)"), "{f}");
    // Expectations: checked on the view, the failure says what was found.
    let mut v = view(Phase::WaveLost, 200);
    v.waves_won = 1;
    v.saved = Some(0.25);
    for (body, found) in [
        ("expect phase == wave_won\n", "phase is wave_lost"),
        ("expect phase != wave_lost\n", "phase is wave_lost"),
        ("expect wave >= 2\n", "wave is 1"),
        ("expect waves_won == 0\n", "waves_won is 1"),
        ("expect saved > 0.5\n", "saved is 0.25"),
    ] {
        let f = fail(body, &v);
        assert_eq!((f.check, f.line), (Check::Expectation, Some(6)), "{body:?}");
        assert!(f.message.contains(found), "{body:?}: {f}");
        assert!(f.to_string().contains(&format!("line 6 (`{}`)", body.trim())), "{f}");
    }
    let f = fail("expect saved > 0.5\n", &prep);
    assert!(f.message.contains("no wave has ended yet"), "{f}");
    // Passing expectations don't stop the script.
    let mut it = Interpreter::new(&parse("expect phase == wave_lost\nexpect wave == 1\nexpect waves_won <= 1\nexpect saved < 0.3\nexpect saved >= 0.25\nnext\n").unwrap(), lim);
    assert_eq!(it.next(&v), Op::Apply { line: 11, action: Action::NextWave });
    assert_eq!(Cmp::parse("<=").unwrap(), Cmp::Le);
}

/// The tracer bullet: a short game on the Marais played natively, then its
/// record verified with the header's setup as the expected run.
#[test]
fn a_game_plays_and_its_record_verifies_with_the_declared_setup() {
    let level = common::level("paris-marais");
    let cards = CardDb::default_cards();
    let s = parse("start\nuntil wave_end\nexpect phase == wave_lost\nretry\nplay 2 buildings 338,224,248\nstart\nuntil wave_end\nexpect wave == 1\nend\n").unwrap();
    let expected = play::expected_run(&s, &cards);
    assert_eq!(expected.seed, Some(2));
    assert_eq!(expected.deck, Some(cards.starter_deck_ids()));
    assert_eq!(expected.population_multiplier.map(f32::to_bits), Some(0.3f32.to_bits()));
    let played = play::play_and_verify(&s, &level, common::cfg(), cards.clone()).unwrap_or_else(|f| panic!("{f}"));
    assert_eq!(played.record.setup.seed, 2);
    assert!(played.summary.checked.all(), "seed, deck and multiplier checked");
    assert_eq!(played.summary.retries, 1);
    // A failed expectation stops the game and names its line.
    let s = parse("start\nuntil wave_end\nexpect phase == match_won\nnext\n").unwrap();
    let f = play::play_and_verify(&s, &level, common::cfg(), cards.clone()).unwrap_err();
    assert_eq!((f.check, f.line), (Check::Expectation, Some(8)), "{f}");
    // A refused action is an action failure.
    let s = parse("next\n").unwrap();
    let f = play::play_and_verify(&s, &level, common::cfg(), cards.clone()).unwrap_err();
    assert_eq!((f.check, f.line), (Check::Action, Some(6)), "{f}");
    assert!(f.message.contains("next_wave refused"), "{f}");
    // A deck the cards don't know: the match can't be set up.
    let s = play::Script::parse("game t\nlevel paris-marais\nseed 2\ndeck no_such_card\nmultiplier 0.3\n").unwrap();
    let f = play::play_and_verify(&s, &level, common::cfg(), cards).unwrap_err();
    assert_eq!((f.check, f.line), (Check::Setup, None), "{f}");
}

/// Headless time is ticks: the interpreter and the native runner never read
/// a clock or wait (`Match::step`, not `step_timed`).
#[test]
fn headless_play_never_waits_on_wall_time() {
    let src = include_str!("../src/play.rs");
    for clock in ["Instant", "SystemTime", "sleep", "step_timed", "Clock"] {
        assert!(!src.contains(clock), "play.rs mentions {clock}");
    }
}
