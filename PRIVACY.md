# Privacy: Clear to Pay for Jira

Clear to Pay runs entirely on Atlassian's Forge platform ("Runs on Atlassian"). It calls no outside servers and sends no data out of your Atlassian site.

## What it stores

In the app's own Forge storage, on Atlassian's infrastructure, for your site only:

- Each purchase order set up in the Clear to Pay panel: item, quantity, price, currency, the Jira account IDs of the buyer, supplier, receiver and supplier's rep, the two gate counts, the invoice's attachment ID, file name, invoice number, amount and SHA-256 fingerprint, the supplier's approval, and the audit trail of who did what and when.
- A supplier register: the supplier's Jira account ID, the legal name finance typed when verifying it, who verified it and when.
- The supplier's payout account, **only** as a masked form (the last four characters) and a one-way salted hash used to notice a change. The full account number is never stored.
- Site settings: demo mode and the list of finance approvers.

It also writes a small "clear-to-pay" property on each order's Jira issue (status, amount, currency, reasons held) so the order can be found with Jira search and shown on the dashboard. It adds comments and a cleared-to-pay label to the issue.

## What it does not do

- It moves no money. It tells your team whether a payment is cleared; your normal payment process pays.
- It stores no bank account numbers, passwords or personal details beyond the Jira account IDs and names above.
- It sends nothing outside Atlassian, and uses no analytics or tracking.

## Who can see it

The panel, the dashboard and Jira search only show orders on issues the viewer can already open in Jira. The settings page is for Jira admins.

## Removing data

Uninstalling the app removes its Forge storage, as Atlassian's platform does for every Forge app. Comments, the label and the issue property stay on the issues until someone deletes them.

## Contact

Joseph Anyasi, via GitHub issues: https://github.com/joezzy-web3/clear-to-pay-jira/issues
