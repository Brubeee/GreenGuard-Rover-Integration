import unittest
from model_tester import rank_predictions
class P:
    data=[0.1, 0.7, 0.2]
class R:
    probs=P()
    names={0:"a",1:"b",2:"c"}
class TestRanking(unittest.TestCase):
    def test_order(self):
        r=rank_predictions(R())
        self.assertEqual([x[0] for x in r],["b","c","a"])
    def test_rejects_detector(self):
        with self.assertRaises(ValueError):
            rank_predictions(type("R",(),{"probs":None})())
if __name__=="__main__":unittest.main()
