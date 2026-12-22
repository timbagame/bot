//! Chats that Telegram limits, and work that waits for one of them.

use tokio::time::Instant;

use super::*;

#[tokio::test(start_paused = true)]
async fn a_limit_of_a_chat_holds_up_nobody_else() {
    // The client itself waits for up to a minute.
    for seconds in [40, 3_000] {
        let table = table();
        follow_public_games(&table, FEED);
        let game = open_game(&table).await;
        for chat_id in [GROUP, FEED] {
            miss(&table, &game, chat_id, now_ms());
        }
        recover(&table);
        table.test.tg.limit("editMessageCaption", seconds);
        let start = Instant::now();
        round_now(&table).await;
        assert_eq!((start.elapsed(), calls(&table).len()), (Duration::ZERO, 2));
        assert_eq!(missing(&table), [FEED]);
        table.wait(Duration::from_secs(seconds - 1)).await;
        round_now(&table).await;
        assert!(calls(&table).is_empty(), "nobody calls Telegram before its time");
        table.wait(Duration::from_secs(1)).await;
        round_now(&table).await;
        assert_eq!(only_call(&table, "1/3 players").1, FEED);
        assert!(missing(&table).is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn a_limit_from_any_message_counts() {
    let table = table();
    let game = open_game(&table).await;
    recover(&table);
    table.test.tg.limit("editMessageCaption", 3_000);
    press_join(&table, 8, GROUP, FIRST + 1, &game).await;
    assert_eq!(missing(&table), [GROUP]);
    recover(&table);
    round_now(&table).await;
    assert!(calls(&table).is_empty());
    table.wait(Duration::from_secs(3_000)).await;
    round_now(&table).await;
    only_call(&table, "2/3 players");
}

#[tokio::test(start_paused = true)]
async fn a_menu_that_waits_holds_up_nobody_else() {
    let table = table();
    for chat_id in [GROUP, FEED] {
        giveaway(&said(&table, 5, 7, chat_id, "/ga")).await.unwrap();
    }
    disturb(&table, TROUBLES[1], &["editMessageText"]);
    for (message_id, chat_id) in [(FIRST, GROUP), (FIRST + 1, FEED)] {
        let data = confirm("0.5");
        setup_press(&pressed(&table, message_id, 7, chat_id, &data), &data).await.unwrap();
    }
    recover(&table);
    table.test.tg.limit("editMessageText", 40);
    let (start, app) = (Instant::now(), &table.test.app);
    let shown = async || {
        catch_up(app.clone(), Shutdown::new()).await.unwrap();
        (calls(&table).len(), creating(&table).len())
    };
    assert_eq!((shown().await, start.elapsed()), ((2, 1), Duration::ZERO));
    assert_eq!(shown().await, (0, 1));
    table.wait(Duration::from_secs(40)).await;
    assert_eq!(shown().await, (1, 0));
}

#[tokio::test(start_paused = true)]
async fn a_new_game_goes_on_while_its_chat_waits() {
    let table = table();
    table.test.tg.limit("sendVideo", 50);
    let start = Instant::now();
    coinflip(&said(&table, 5, 7, GROUP, "/cf 5 TIMBA 3")).await.unwrap();
    // Somebody joins from a list of games in the same chat.
    let game = active_game(&table);
    super::super::super::join(&pressed(&table, 77, 8, GROUP, "join"), &game.to_base58()).await.unwrap();
    assert_eq!(table.chain().game(&game).unwrap().participants.len(), 2);
    // A round leaves the message to the work that has it already.
    catch_up(table.test.app.clone(), Shutdown::new()).await.unwrap();
    assert!(start.elapsed() < Duration::from_secs(40), "{:?}", start.elapsed());
    assert_eq!((table.test.tg.calls("sendVideo").len(), missing(&table)), (1, vec![GROUP]));
    table.idle().await;
    assert_eq!(start.elapsed().as_secs() / 10, 5);
    let sent = table.test.tg.calls("sendVideo");
    assert_eq!((sent.len(), &sent[1]["reply_parameters"]["message_id"]), (2, &json!(5)));
    let edits = table.test.tg.calls("editMessageCaption");
    assert_eq!(edits.len(), 1);
    assert!(edits[0]["caption"].as_str().unwrap().contains("2/3 players"));
    assert_eq!(table.test.tg.calls("deleteMessage").len(), 1);
    assert!(missing(&table).is_empty());
}
