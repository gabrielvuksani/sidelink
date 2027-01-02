#!/bin/bash
# Puts the old behaviour of the phone back, one fault after the other, and wants the new tests to notice each. Changes only this throwaway copy.
set -uo pipefail
bad=0; n=0
try() { # name, file, old, new, test
  [ -z "${NAMES:-}" ] || [[ "$1" =~ ${NAMES} ]] || return 0; [ -z "${ONLY15:-}" ] || [ -n "${NEW15:-}" ] || return 0; [ -z "${ONLYDD:-}" ] || [ -n "${NEWDD:-}" ] || return 0; [ -z "${ONLY17:-}" ] || [ -n "${NEW17:-}" ] || [[ "$1" =~ ${ALSO:-^$} ]] || return 0; [ -z "${ONLY16:-}" ] || [ -n "${NEW16:-}" ] || return 0; [ -z "${ONLYDD4:-}" ] || [ -n "${NEWDD4:-}" ] || [[ "$1" =~ ${ALSO:-^$} ]] || return 0; n=$((n+1)); [ $((n % 2 + 1)) = "${PART:-$((n % 2 + 1))}" ] || return 0
  echo "== $1"; cp "$2" "$RUNNER_TEMP/whole.swift"
  OLD="$3" NEW="$4" python3 - "$2" <<'P' || { echo "WRONG: this fault does not fit"; bad=1; return; }
import os, sys
path = sys.argv[1]; text = open(path, encoding='utf8').read(); old = os.environ['OLD']
if text.count(old) != 1: sys.exit(f'{text.count(old)} times')
open(path, 'w', encoding='utf8').write(text.replace(old, os.environ['NEW']))
P
  xcodebuild -project ios-helper/SidelinkHelper/SidelinkHelper.xcodeproj -scheme SidelinkHelper -configuration Debug -destination "platform=iOS Simulator,id=$SIMULATOR_ID" -destination-timeout 120 \
    -derivedDataPath "$RUNNER_TEMP/sidelink-simulator-derived-data" -parallel-testing-enabled NO -test-timeouts-enabled YES -maximum-test-execution-time-allowance 60 "-only-testing:SidelinkHelperTests/$5" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO test > "$RUNNER_TEMP/broken.log" 2>&1
  grep -E "${5%%/*}.swift:[0-9]+: error:" "$RUNNER_TEMP/broken.log" | sed "s/.*${5%%/*}.swift/  noticed at/" | cut -c1-220 | head -4
  grep -qE "${5%%/*}.swift:[0-9]+: error: .*${5##*/}" "$RUNNER_TEMP/broken.log" && echo "GOOD: noticed" || { echo "WRONG: not noticed"; tail -5 "$RUNNER_TEMP/broken.log"; bad=1; }
  cp "$RUNNER_TEMP/whole.swift" "$2"
}
S=ios-helper/SidelinkHelper/Sources/App; AUTH=$S/Coordinators/HelperViewModel+AppleAuth.swift; T=FirstAccountAndSearchTests; TWO=$T/testAnAnswerChangesOnlyTheCodeOfItsOwnAccount; OVER=$T/testEveryRequestAboutAnAccountHearsThatThePairingIsOver
try "a look takes over only the time" $AUTH "                    \$0 = next
" "" $T/testTheWholeRequestIsTakenOverWhenThePhoneLooks
try "an answer changes the code that was opened last" $AUTH "guard let place = appleCodes.firstIndex(where: { \$0.id == request.id && \$0.requestId == request.requestId && \$0.pairing == request.pairing }) else { return false }" "guard let place = appleCodes.indices.last else { return false }" $TWO
try "an older answer takes back what is here" $AUTH "now.code == pending.code else { return false }" "now.requestId == id else { return false }" $T/testAnOlderAnswerTakesNothingBack
try "the look does not hear that the pairing is over" $S/APIClient.swift "        if status == 401 { throw HelperAPIError.unauthorized }
" "" $OVER
try "a press does not hear that the pairing is over" $AUTH "guard !error.isCancellation, isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if error.isSilence" "guard isCurrentPairingIdentity(identity) else { return }
        if error.isSilence" $OVER
try "it asks twice a second while the last check goes on" $AUTH "return request.msLeft.flatMap { \$0 > 0 ? \$0 : nil }" "return request.msLeft" $T/testACodeThatOnlyItsLastCheckKeepsOpenIsNotAskedAboutAllTheTime
try "what somebody typed while they waited goes as well" $S/Models/AppModels.swift "		if let press, press.on == before, press.typed != typed { return typed }
" "" $T/testOnlyWhatWasTypedForTheCodeBeforeGoes
try "a code that was just used is called over" $AUTH "if isCurrentPairingIdentity(identity), now?.status != \"active\", now?" "if isCurrentPairingIdentity(identity), now?" $T/testOpeningACodeThatWasJustUsedTellsNobodyToStartOver
VM=$S/Coordinators; TASK=TaskCodeTests; TYPED=$TASK/testWhatIsTypedIsOnlyForTheCodeThatWasThere; NOW=SourcesAndAccountsTests/testWhatHelpsIsSaidForTheAccountAsItIsNow
try "an older list takes away who has just signed in" $S/Models/Load.swift "        for change in meanwhile where change.at > turn { change.change(&value) }
" "" $T/testAnOlderListDoesNotTakeAwayWhoHasJustSignedIn
try "no look at the codes when the list is read" "$VM/HelperViewModel+Readings.swift" "            if isCurrentPairingIdentity(identity) { await checkAppleCodes(list) }
" "" $T/testTheCodeIsLookedAtAgainWheneverThePhoneLooksAtTheComputer
try "what was typed for the code before stays in the install window" "$VM/HelperViewModel+Install.swift" "            if resolved.codeRequest != before {" "            if false {" $TYPED
try "a pause takes away what was typed" "$VM/HelperViewModel+Install.swift" "            if resolved.status == \"waiting_2fa\", resolved.codeRequest == nil { resolved.codeRequest = before }
" "" $TYPED
try "another code cannot be sent while nobody knows about the one before" "$VM/HelperViewModel+Install.swift" "                activityMutationSuspensions[resolved.id] = nil
" "" $TASK/testANewCodeCanBeSentAlthoughNobodyKnowsAboutTheOneBefore
try "a renewal shows no field for the code" $S/Views/InstallProgressView.swift "            if job.status == \"waiting_2fa\" {" "            if job.status == \"waiting_2fa\", job.operationKind == .install {" $TASK/testARenewalIsFoundFromEverywhereAndTakesItsCodeHere
try "a removal does not hear that the pairing is over" $AUTH "            guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
            errorMessage = error.localizedDescription" "            guard isCurrentPairingIdentity(identity) else { return }
            errorMessage = error.localizedDescription" $OVER
try "somebody with a locked account reads that they are signed in" "$VM/HelperViewModel+AutomaticRenewal.swift" "toastMessage = whatToDo(install) ?? \"You" "toastMessage = \"You" $NOW
try "Renew sends people to a sign-in that is not possible yet" "$VM/HelperViewModel+AutomaticRenewal.swift" "        return install.renewalWords(renewalState(of: install))
" "        return install.instruction(for: stop)
" $NOW
try "a sign-in goes out twice" $S/APIClient.swift "            \"password\": password,
        ])

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)" "            \"password\": password,
        ])

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: true)" RepeatedRequestsTests/testNothingAboutASignInGoesOutTwice
NEW15=1
SAYS=$T/testACodeSaysForWhichRequestItWasTyped; GONE=$T/testWhatWasTypedGoesWithItsCode; ASKS=$T/testASheetThatCannotUseTheSavedPasswordAsksForIt; SHEET=$S/Views/SettingsTab.swift
try "a code for a new account does not say for which request it is" $AUTH "                    password: code.password,
                    code: trimmedCode,
                    requestId: code.requestId" "                    password: code.password,
                    code: trimmedCode,
                    requestId: nil" $SAYS
try "a code for a saved account does not say for which request it is" $AUTH "                    accountId: accountId,
                    code: trimmedCode,
                    requestId: code.requestId" "                    accountId: accountId,
                    code: trimmedCode,
                    requestId: nil" $SAYS
try "a code for a task does not say for which request it is" "$VM/HelperViewModel+Install.swift" "requestId: job.codeRequest?.requestId," "requestId: nil," $TASK/testTheCodeSaysForWhichRequestItWasTyped
try "opening a code only reads it" $S/APIClient.swift "        request.httpMethod = \"POST\"
        request.setValue(token, forHTTPHeaderField: \"x-sidelink-helper-token\")

        // Somebody looks" "        request.setValue(token, forHTTPHeaderField: \"x-sidelink-helper-token\")

        // Somebody looks" $T/testOpeningACodeSendsNoPasswordAlsoWhenItIsOver
try "digits stay when their code has ended" $S/Models/AppModels.swift "guard let now else { return \"\" }" "guard let now else { return typed }" $GONE
try "the sheet does not look when a code has ended" $SHEET "            guard let before else { return }
            twoFACode" "            guard let before, now != nil else { return }
            twoFACode" $GONE
try "digits for an older computer stay when the task is over" "$VM/HelperViewModel+Install.swift" "        if let previous, previous.status == \"waiting_2fa\", previous.id != resolved.id || resolved.status != \"waiting_2fa\" { forgetInstallCode() }
" "" $TASK/testAnOlderComputerTakesNothingAwayWhileTheTaskWaits
try "the sheet does not see that the saved password was refused" $SHEET "account?.signInWay == .form || model.applePasswordsToType" "model.applePasswordsToType" $ASKS
try "the sheet does not hear that the saved password cannot be read" $SHEET "account?.signInWay == .form || model.applePasswordsToType.contains(accountId)" "account?.signInWay == .form" $ASKS
try "the phone does not look at the account again after a refusal" $AUTH "            // What its owner can do now is not what it was before the press.
            _ = await readAccounts(for: identity)
" "" $ASKS
try "the same sentence stands there twice" $SHEET "} else if formNote != problem {" "} else if !formNote.isEmpty {" $ASKS
try "the form opens without the address" $SHEET "            if let now, appleId.isEmpty { appleId = now }
        }
        .task {" "        }
        .task {" $ASKS
NEWDD=1
W=WaitingForAppleTests; API=$S/APIClient.swift; BACK=$S/Networking/BackgroundTime.swift
try "a sign-in gets thirty seconds" $API "        configuration.timeoutIntervalForRequest = 8 * 60" "        configuration.timeoutIntervalForRequest = 30" $W/testOnlyWhatWaitsForAppleWaitsEightMinutes
try "the wish for a new code gets thirty seconds" $API "[\"appleId\": appleId].merging(requestId.map { [\"requestId\": \$0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, policy: .apple, mayRepeat: false)" "[\"appleId\": appleId].merging(requestId.map { [\"requestId\": \$0] } ?? [:]) { _, new in new })

        let (data, response) = try await perform(request, mayRepeat: false)" $W/testOnlyWhatWaitsForAppleWaitsEightMinutes
try "iOS is not told that the time is over" $BACK "            time.giveBack()
        }
        defer" "        }
        defer" $W/testTheTimeInTheBackgroundEndsLikeALostConnection
try "it waits on when the time in the background is over" $BACK "            running.cancel()
            //" "            //" $W/testTheTimeInTheBackgroundEndsLikeALostConnection
try "a saved sign-in without an answer only says so" $AUTH "                guard onlyOpensCode else { return await lookAfterSilence(about: account.appleId, before: account, pairingIdentity: identity) }
" "" $W/testItIsSignedInByNow
try "an account that only works as before counts as signed in now" $AUTH "before?.status != \"active\" || now.lastAuthAt != before?.lastAuthAt" "true" $W/testNobodyKnowsSoTheSameSignInLeadsThere
try "nobody opens the code that is there" $AUTH "if let now, now.needs == \"code\", let request" "if let now, now.needs == \"nothing\", let request" $W/testItHasACodeOpenByNow
try "nobody reads why it did not work" $AUTH "        say(why ?? Self.noAnswerToSignIn" "        say(Self.noAnswerToSignIn" $W/testItDidNotWorkAndTheAccountSaysWhy
try "a code without an answer only says so" $AUTH "        if error.isSilence { return await lookAfterSilence(about: code, before: before, pairingIdentity: identity) }
" "" $W/testWhatBecameOfACodeIsSaidOnce
try "the look after a code changes nothing" $AUTH "            await checkAppleCode(for: code.appleId, isAnswer: true)
        }
        // When" "            await checkAppleCode(for: code.appleId)
        }
        // When" $W/testWhatBecameOfACodeIsSaidOnce
try "it looks from the background" $AUTH "        await BackgroundTime.waitUntilInFront()
        guard isCurrentPairingIdentity(identity) else { return }
        _ = await" "        guard isCurrentPairingIdentity(identity) else { return }
        _ = await" $W/testItLooksOnlyWhenSomebodyIsBack
try "the first account does not hear that it is used" $AUTH " || isNew && primarySigningAccountId == account.id" "" $W/testItIsSignedInByNow
try "the sheet closes although a password is missing" $SHEET "if case .reauth = mode { return !hasForm }" "" $W/testACodeThatBelongsToAnotherPasswordLeadsToThePassword
try "it says that the code is over as well" $AUTH "now?.status != \"active\", now?.signInWay ?? .saved == .saved {" "now?.status != \"active\" {" $W/testACodeThatBelongsToAnotherPasswordLeadsToThePassword
NEWDD4=1
GOES=$W/testClosingTheSheetEndsNothingAndOpeningItAgainStartsNothing; FORM=$W/testTheSameForTheFormOfANewAccount; OPENS=$W/testOpeningACodeBelongsToTheAppAsWell; PAIR=$W/testNothingOfItOutlivesThePairing; QUIET=$W/testACancellationHasNoWords; LATE=$W/testALockThatComesWhileTheCodeIsOpenIsSaidInEverySheet; LOCK=$W/testAfterALockTheAccountSaysWhatHelpsAndNotThatTheCodeIsOver; VMF=$S/ViewModels/HelperViewModel.swift
try "the end of the first one closes a sheet that was opened since" $SHEET "if presence.isHere, isDone { dismiss() }" "if isDone { dismiss() }" $W/testTheEndOfASignInLeavesASheetAloneThatWasOpenedSince
try "the sheet of the press stays" $SHEET "if presence.isHere, isDone { dismiss() }" "" $W/testTheSheetOfThePressClosesItself
try "a sheet that watched does not say that it ended well" $SHEET "{ hasSignedIn = true }" "{ }" $GOES
try "the form does not take over the sign-in it began before" $SHEET "pendingContext?.appleId ?? signInToTakeOver" "pendingContext?.appleId" $FORM
try "a missing password outlives the pairing" $VMF "        applePasswordsToType = []
" "" $PAIR
try "a cancelled code has words" $AUTH "guard !error.isCancellation, isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if error.isSilence" "guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if error.isSilence" $QUIET
try "a cancelled sign-in counts as silence" $AUTH "self is URLError && !isCancellation" "self is URLError" $QUIET
try "the end of the time in the background is no silence" $BACK "throw time.isOver ? URLError(.networkConnectionLost) : error" "throw error" $W/testTheTimeInTheBackgroundEndsLikeALostConnection
try "no answer hides why Apple sent no code" $AUTH ", now.codeProblem == code.codeProblem else" " else" $W/testWhyAppleSentNoNewCodeIsSaidAlsoWhenTheAnswerWasLost
try "an older computer is not asked for its list" $AUTH "        if code.requestId == nil {
            // An older" "        if false {
            // An older" $W/testAnOlderComputerSaysWithItsListWhatBecameOfACode
try "after a lock the sheet says that the code is over" $AUTH "now?.status != \"active\", now?.signInWay ?? .saved == .saved {" "now?.status != \"active\", now?.signInWay != .form {" $LOCK
try "a locked account can be signed in to again" $SHEET "} else if isOnlyForComputer {" "} else if false {" $LOCK
try "the sheet of a locked account closes without a word" $SHEET "problem == nil, !isOnlyForComputer else" "problem == nil else" $LOCK
try "the list still says what it was before the lock" $AUTH "                if let account, let place = accounts.firstIndex(where: { \$0.id == account.id }) { accounts[place] = account }
" "" $LATE
try "the form of a locked account stays" $SHEET "        if isOnlyForComputer { return false }
" "" $LATE
NEW16=1
VIEW=$W/testEveryScreenShowsOnlyWhatGoesOnWithItsOwnAccount; WHILE=$W/testAnAccountEndsWhileAnotherOneStillSignsIn; SAME=$W/testTheSameCodeIsBroughtUpToDateWhereItIs; REMOVE=$W/testAnAccountIsNotRemovedWhileItSignsIn; TURNS=$W/testALockAfterATypedPasswordTurnsTheFormIntoWhatToDo; KEEPS=$W/testALockedAccountLosesNoOtherMessage; AGAIN=$W/testAClosedCodeIsOpenedAgainWithWhatGoesOnWithIt
START="        guard goingOn(with: appleId) == nil else { return nil }
        let errand"
try "nobody asks what became of the code before saying to start over" $AUTH "                await checkAppleCode(for: code.appleId, because: error, isAnswer: true)
" "" $T/testThePhoneAsksWhatBecameOfTheCodeBeforeItSaysToStartOver
try "opening one code takes the other away" $AUTH "else { return appleCodes.append(code) }" "else { return appleCodes = [code] }" $TWO
try "one press for a code holds up no other press for it" $AUTH "$START" "        let errand" $T/testOnePressForACodeKeepsEveryOtherOneWaiting
try "the end of one sign-in ends what goes on with another" $AUTH "if appleErrands[key] == errand { appleErrands[key] = nil }" "if appleErrands[key] == errand { appleErrands = [:] }" $T/testASignInThatEndsLeavesTheOtherOneBusy
try "a typed sign-in without an answer only says so" $AUTH "            await lookAfterSilence(about: appleId, before: before, pairingIdentity: identity)" "            await hear(error, about: appleId, pairingIdentity: identity)" $W/testItIsSignedInByNow
try "the form does not say how long it can take" $SHEET "                        if let kind = underWay ?? model.goingOn(with: entered) {
                            waiting(for: kind)
                        } else if hasSignedIn" "                        if hasSignedIn" $W/testTheSheetSaysHowLongItCanTakeAlsoWhenItIsOpenedAgain
try "the other sheet does not say how long it can take" $SHEET "                        if let kind = underWay {
                            waiting(for: kind)
                        } else if hasSignedIn" "                        if hasSignedIn" $W/testTheSheetSaysHowLongItCanTakeAlsoWhenItIsOpenedAgain
try "a sign-in ends with its sheet" $AUTH "        await Task {
            await work()
            end(errand)
        }.value" "        await work()
        end(errand)" $GOES
try "opening it again sends a second one" $AUTH "$START" "        let errand" $GOES
try "opening it again asks for the code a second time" $AUTH "$START" "        let errand" $OPENS
try "two presses at once are two sign-ins" $AUTH "$START" "        let errand" $W/testTwoPressesAtOnceAreOneSignIn
try "a sheet that only watches closes at once" $SHEET "private var isDone: Bool { underWay == nil && isSettled }" "private var isDone: Bool { isSettled }" $GOES
try "somebody can type what the end takes away" $SHEET "                            .accessibilityLabel(\"Apple Account\")
                            .disabled(underWay != nil)" "                            .accessibilityLabel(\"Apple Account\")" $FORM
try "opening a code says that it signs in" $SHEET "case .opensCode: return \"Asking your computer for the code…\"" "case .opensCode: return \"Signing in to Apple. The first time this can take a minute, and longer on a slow connection.\"" $OPENS
try "a sign-in outlives the pairing" $VMF "        appleErrands = [:]
        appleSignInProblems" "        appleSignInProblems" $PAIR
try "a cancelled sign-in has words" $AUTH "guard !error.isCancellation, isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if case" "guard isCurrentPairingIdentity(identity), !handleAuthorityLossIfUnauthorized(error, pairingIdentity: identity) else { return }
        if case" $QUIET
try "after a lock the phone says by itself that the code is over" $AUTH "?? account?.saysWhatElseHelps ?? Self.appleCodeIsOver" "?? Self.appleCodeIsOver" $LATE
try "the sheet closes before the account is read" $SHEET "underWay != .signsIn, underWay != .opensCode, isSettled { dismiss() }" "problem == nil { dismiss() }" $LOCK
try "a sign-in holds up the whole app" $VMF "var isLoading: Bool { !busy.isEmpty }" "var isLoading: Bool { !busy.isEmpty || !appleErrands.isEmpty }" $VIEW
try "a sign-in holds up the other screens" $VMF "var isLoading: Bool { !busy.isEmpty }" "var isLoading: Bool { !busy.isEmpty || !appleErrands.isEmpty }" $W/testASignInChangesNothingOnTheOtherScreens
try "somebody is told to add the account that is being added" $VMF "            if appleErrands.values.contains(where: { \$0.kind == .signsIn || \$0.kind == .checksCode }) { return \"Wait until your Apple Account is signed in\" }
" "" $W/testAnInstallWaitsForTheFirstAccount
try "a press for a code that is gone speaks into a sign-in" $AUTH "        guard let errand = start(kind, for: appleId) else { return nil }
        let before = account(with: appleId)" "        let errand = AppleErrand(kind, for: appleId)
        let before = account(with: appleId)" $REMOVE
try "every sheet shows what goes on with any account" $SHEET "AppleErrand.Kind? { model.goingOn(with: pendingContext?.appleId ?? address) }" "AppleErrand.Kind? { model.appleErrands.values.first?.kind }" $VIEW
try "a sheet whose own sign-in has ended waits for the other one" $SHEET "AppleErrand.Kind? { model.goingOn(with: pendingContext?.appleId ?? address) }" "AppleErrand.Kind? { model.appleErrands.values.first?.kind }" $WHILE
try "Pair Again waits for a sign-in" $SHEET "isLoading: model.isPairing," "isLoading: model.isPairing || !model.appleErrands.isEmpty," $VIEW
try "the card in Settings does not say what goes on" $SHEET "Label(whatGoesOn(with: account) ?? (account" "Label((account" $VIEW
try "the card offers to remove an account that signs in" $SHEET "        .disabled(model.goingOn(with: account.appleId) != nil)
" "" $VIEW
try "an account is removed while it signs in" $AUTH "        guard goingOn(with: accounts.first { \$0.id == accountId }?.appleId) == nil else { return }
" "" $REMOVE
try "the same code opened again is another one" $AUTH "= isTheSame ? before.updated(with: code) : code" "= code" $SAME
try "a closed code is opened again without what goes on with it" $SHEET "Button(underWay == .sendsCode ? \"Sending…\" : \"Send a New Code\")" "Button(\"Send a New Code\")" $AGAIN
try "a sheet that opens shows its button for a moment" $SHEET "            if case .reauth(let accountId, let opensCode) = mode, !startedReauth {" "            try? await Task.sleep(for: .milliseconds(200))
            if case .reauth(let accountId, let opensCode) = mode, !startedReauth {" $W/testASheetThatOpensShowsNoButtonForAMoment
try "a lock after a typed password leaves the form" $AUTH "            // What its owner can do now is not what it was before the press.
            _ = await readAccounts(for: identity)
" "" $TURNS
try "a lock is said in two different ways" $AUTH "about: appleId, untilALock: error.givesWayToALock)" "about: appleId)" $TURNS
try "the locked sheet says the same twice" $SHEET "let error = problem, error != whatToDo {" "let error = problem {" $KEEPS
try "the locked sheet swallows another message" $SHEET "let error = problem, error != whatToDo {" "let error = problem, !isOnlyForComputer {" $KEEPS
try "What to Do is empty beside a message" $SHEET "                            if let whatToDo {" "                            if problem == nil, let whatToDo {" $KEEPS
NEW17=1
STAYS=$W/testARefusalThatEndsTheCodeStaysInItsSheet; OLDER=$W/testWhatAnOlderComputerRefusesIsSaidToo; BESIDE=$W/testNothingSaysToSignInAgainBesideALock; LONG=$W/testASheetDoesNotWaitLongForTheCodeThatIsOpen; WAITS=$W/testTheWaitingLineSaysWhatItWaitsFor
try "the code goes before the accounts are read" $AUTH "                _ = await readAccounts(for: identity)
                let isReplaced" "                endCode(for: code.appleId)
                _ = await readAccounts(for: identity)
                let isReplaced" $STAYS
try "what an older computer refuses is lost when its list ends the code" $AUTH "let isReplaced = appleCode(for: code.appleId) != nil && !isOpen(code)" "let isReplaced = !isOpen(code)" $OLDER
try "a refusal is said although somebody is signed in by now" $AUTH "                if await finishIfSignedIn(code.appleId, since: before, pairingIdentity: identity) { return }
                endCode" "                endCode" $OLDER
try "an old sentence covers the lock" $AUTH "account.signInWay == .onComputer else { return words }" "account.signInWay != .saved else { return words }" $W/testALockIsSaidAlsoWhenTheAccountsCannotBeRead
try "a code that is over says so beside a lock" $AUTH "return say(error.localizedDescription, about: code.appleId, untilALock: true)" "return say(error.localizedDescription, about: code.appleId)" $STAYS
try "a code that is over by itself says so beside a lock" $AUTH "?? Self.appleCodeIsOver, about: appleId, untilALock: true)" "?? Self.appleCodeIsOver, about: appleId)" $BESIDE
try "no answer stands beside a lock" $AUTH "say(why ?? Self.noAnswerToSignIn, about: appleId, untilALock: true)" "say(why ?? Self.noAnswerToSignIn, about: appleId)" $BESIDE
try "a computer that gives no reasons says nothing of the lock" $AUTH "now?.whyItWaits == before?.whyItWaits" "now?.waitsBecause == before?.waitsBecause" $BESIDE
try "a refusal about a lock stays when the lock comes later" $AUTH "about: appleId, untilALock: error.givesWayToALock)" "about: appleId)" $W/testALockIsSaidAlsoWhenTheAccountsCannotBeRead
try "the sheet keeps its sentence when the lock comes later" $AUTH "return stillHelps(appleCode(for: appleId)?.error ?? appleSignInProblems[PendingAppleAuthContext.key(of: appleId)], about: appleId)" "return appleCode(for: appleId)?.error ?? appleSignInProblems[PendingAppleAuthContext.key(of: appleId)]" $BESIDE
try "the screen behind keeps its sentence when the lock comes later" "$VM/HelperViewModel+Readings.swift" "        keepWhatStillHelps()
" "" $BESIDE
try "a lock of another account takes the message away" $AUTH "        let words = stillHelps(errorMessage, about: appleId)" "        let words = accounts.contains { \$0.signInWay == .onComputer } && !appleId.isEmpty ? nil : errorMessage" $W/testALockOfAnotherAccountTakesNoMessageAway
try "the sheet waits minutes for the open code" $API "perform(request, policy: .foregroundLiveness, mayRepeat: true)" "perform(request, mayRepeat: true)" $LONG
try "the sheet does not show that it asks" $SHEET "                        if underWay == .opensCode {
                            waiting(for: .opensCode)
                        } else if let problem" "                        if let problem" $LONG
try "no answer to opening sends people to a new sign-in" $AUTH "say(hasCode ? Self.noAnswerToOpening : Self.noAnswerToSignIn" "say(Self.noAnswerToSignIn" $LONG
try "the line calls a check a sign-in" $SHEET "case .checksCode: return \"Checking the code…\"" "case .checksCode: return \"Signing in to Apple. The first time this can take a minute, and longer on a slow connection.\"" $WAITS
try "the card does not say that it asks" $SHEET "case .opensCode: return \"Asking…\"" "case .opensCode: return nil" $VIEW
try "a late answer takes the last code back, when it is opened again" $S/Models/AppModels.swift "		guard !isNewer(than: now.requestId, now.codesSent) else { return self }
" "" $SAME
try "a late answer takes the last code back" $S/Models/AppModels.swift "		guard !isNewer(than: request.id, request.codesSent) else { return self }
" "" $SAME
try "a form that opens with a code shows too late what goes on" $SHEET "AppleErrand.Kind? { model.goingOn(with: pendingContext?.appleId ?? address) }" "AppleErrand.Kind? { model.goingOn(with: address) }" $W/testAFormThatOpensWithACodeShowsWhatGoesOnWithIt
try "an older computer is asked for its open code" $AUTH "        if onlyOpensCode, let code = appleCode(for: account.appleId), code.requestId == nil { return }
" "" $W/testTheOpenCodeOfAnOlderComputerStaysAsItIs
[ "$bad" = 0 ] && echo "ALL NOTICED"
exit $bad
