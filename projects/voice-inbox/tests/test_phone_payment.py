"""Which presses pay, and whether the approved purpose covers them (phone_payment.py)."""

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))
import phone_payment as pay  # noqa: E402

YES = "To pay Rs 450 to Ravi Kumar"


@pytest.mark.parametrize("text, found", [
    ("Pay ₹450", {("INR", 45000)}), ("₹ 1,20,000.50", {("INR", 12000050)}), ("Rs.450 INR 20", {("INR", 45000), ("INR", 2000)}),
    ("450 rupees", {("INR", 45000)}), ("$20 and €5", {("USD", 2000), ("EUR", 500)}), ("₹2 lakh", {("INR", 20000000)}),
    ("₹1.5k", {("INR", 150000)}), ("hours 450", set()), ("call 98450 12345", set())])
def test_amounts(text, found):
    assert pay.amounts(text) == found


@pytest.mark.parametrize("purpose, named", [
    (YES, (("INR", 45000), ["ravi", "kumar"])),
    ("transfer Rs 1,500.50 to ravi@okaxis for lunch", (("INR", 150050), ["ravi", "okaxis"])),
    ("book the cab and pay Rs 240 to Uber", (("INR", 24000), ["uber"])),
    ("pay Ravi", None), ("pay Rs 450", None), ("pay Rs 450 to him", None), ("pay the bill to Airtel", None),
    ("pay Rs 450 to Ravi and pay Rs 90 to Asha", None), ("approve the sign-in", None)])
def test_a_purpose_names_one_amount_and_one_payee(purpose, named):
    assert pay.approved(purpose) == named


@pytest.mark.parametrize("label, screen", [
    ("Pay ₹450", "Ravi Kumar UPI"), ("Pay", "To Ravi Kumar ₹450"), ("Confirm", "Paying RAVI KUMAR ₹ 450 total"),
    ("", "Payment to Ravi Kumar ₹450 fee ₹0")])
def test_the_approved_payment_goes_through(label, screen):
    assert pay.refusal(YES, label, screen) is None


@pytest.mark.parametrize("label, screen", [
    ("Pay ₹4,500", "Ravi Kumar"), ("Pay ₹450", "Ravi Sharma"), ("Pay ₹450", "Kumar Ravi"), ("Pay", "Ravi Kumar"),
    ("Pay", "Ravi Kumar ₹450 total ₹470"), ("Confirm", "Pay Ravi Kumar $450"), ("Pay ₹450 + ₹5 fee", "Ravi Kumar"),
    ("Swipe", "Ravi Kumar payment ₹900"), ("Pay ₹450 lakh", "Ravi Kumar")])
def test_another_amount_or_name_is_refused(label, screen):
    assert "Nothing was pressed" in pay.refusal(YES, label, screen)


@pytest.mark.parametrize("label, screen, refused", [
    ("Buy now", "Shoes", True), ("Place order", "Cart", True), ("Continue", "Total ₹99", True), ("Confirm ₹99", "", True),
    ("Send", "Amma: come home", False), ("Search", "Price ₹99", False), ("Continue", "Welcome", False), ("", "Settings", False)])
def test_without_a_payment_in_the_yes_only_other_presses_pass(label, screen, refused):
    why = pay.refusal("To approve the sign-in", label, screen)
    assert bool(why) is refused and (not refused or "ask again" in why)
